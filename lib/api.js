// JSON API for the browser half.
//
// The panel is deliberately dumb: it never talks to a backend directly, it asks
// these methods. That keeps path rules (`~` expansion, workspace-relative
// paths, symlink-free limits) in one implementation that the model's `remote`
// tool and the tree/editor share.
//
// Every method takes a plain object and returns JSON-serialisable data or
// throws. The route layer in `index.js` turns a throw into `{ok:false,error}`.

import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { access, mkdir as fsMkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { containerRootUnc, containerUncPath } from './backends/docker.js'
import {
  REMOTE_MARKER,
  dataDir,
  loadState,
  makeMirrorLeaf,
  makeWorkspaceId,
  normalizeSettings,
  saveState,
} from './state.js'
import { requireString, resolveScope, resolvePath } from './scope.js'
import { readSshConfig } from './ssh-config.js'
import { setPassword, removePassword } from './secrets.js'

/**
 * Docker workspaces live on a local mirror directory, but the terminal plugin
 * needs to know which container the directory stands for. This marker is the
 * contract: `@lylgj/dsh-terminal` walks up from the workspace directory, finds
 * `.dsh-docker.json`, and opens `docker exec -it <container>` there instead of
 * a Windows shell. Keep the shape in sync with that plugin's `findDockerWorkspace`.
 * @param {string} dshPath local mirror directory
 * @param {string} targetId e.g. "docker:ubuntu26"
 * @param {string} remotePath directory inside the container
 */
async function writeDockerMarker(dshPath, targetId, remotePath) {
  if (!targetId.startsWith('docker:')) return
  const container = targetId.slice('docker:'.length)
  if (container === '') return
  const marker = { container, path: typeof remotePath === 'string' ? remotePath : '' }
  await writeFile(join(dshPath, '.dsh-docker.json'), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

/**
 * Name the remote target a mirror directory stands for. The right sidebar reads
 * this marker to decide that a path is a remote workspace and which backend
 * serves it — Docker keeps its own `.dsh-docker.json` on top for the terminal
 * plugin, and both markers coexist.
 * @param {string} dshPath local mirror directory
 * @param {string} targetId e.g. "ssh:prod" or "docker:ubuntu26"
 * @param {string} remotePath directory on the remote side
 */
async function writeRemoteMarker(dshPath, targetId, remotePath) {
  if (typeof targetId !== 'string' || targetId === '') return
  const marker = { targetId, path: typeof remotePath === 'string' ? remotePath : '' }
  await writeFile(join(dshPath, REMOTE_MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

/** Filesystem-safe stem for a target id: "docker:ubuntu26" -> "docker-ubuntu26". */function targetStem(targetId) {
  return String(targetId).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'target'
}

/**
 * Where one (target, remote path) pair is mirrored locally.
 *
 * The leaf directory keeps the friendly `ws-<basename>` name because the DSH
 * sidebar shows a workspace's directory basename as its title — users asked to
 * keep seeing plain `ws-dup`, not `ws-dup-2`. Uniqueness therefore has to move
 * to the parent: `<stem>-<hash of target + path>`. Two different in-container
 * directories that happen to share a basename get distinct mirror dirs, so
 * their `.dsh-docker.json` markers can never overwrite each other.
 * @param {string} targetId e.g. "docker:ubuntu26"
 * @param {string} remotePath canonical path on the remote side
 * @param {string} leaf leaf directory name (already `ws-…`)
 */
function mirrorPathFor(targetId, remotePath, leaf) {
  const digest = createHash('sha256').update(`${targetId}\u0000${remotePath}`).digest('hex').slice(0, 8)
  return join(dataDir(), 'mirrors', `${targetStem(targetId)}-${digest}`, leaf)
}

/** Basename of a remote path, used as the friendly leaf name. */
function leafNameFor(remotePath, fallback) {
  return String(remotePath).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || fallback
}

/**
 * Pick the mirror directory for a (target, path) pair, honouring mirrors that
 * were created by older versions of this plugin (a flat `mirrors/<leaf>` with a
 * matching `.dsh-docker.json`). Those are still referenced by DSH workspaces
 * already on disk, so reusing them avoids spawning a duplicate workspace; a
 * stale marker that points elsewhere means the directory now belongs to a
 * different pair, and the nested layout takes over.
 * @param {string} targetId e.g. "docker:ubuntu26"
 * @param {string} remotePath canonical path on the remote side
 * @param {string} leaf leaf directory name (already `ws-…`)
 */
async function resolveMirrorDir(targetId, remotePath, leaf) {
  const legacy = join(dataDir(), 'mirrors', leaf)
  try {
    const raw = await readFile(join(legacy, '.dsh-docker.json'), 'utf8')
    const marker = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const wanted = targetId.startsWith('docker:') ? targetId.slice('docker:'.length) : null
    const sameContainer = wanted === null ? true : marker?.container === wanted
    if (sameContainer && (marker?.path ?? '') === (remotePath ?? '')) return legacy
  } catch {
    /* nothing there yet, or unreadable — fall through to the nested layout */
  }
  return mirrorPathFor(targetId, remotePath, leaf)
}

/**
 * Windows path that exposes a running Docker container's real filesystem, or null.
 *
 * Docker Desktop mounts each running container's merged rootfs inside its
 * `docker-desktop` WSL distribution, and that distribution is shared with Windows
 * over 9p. Handing the host that path makes DSH's own file browser, editor and
 * terminal operate on the container's real files — the same thing WSL workspaces
 * already do — instead of on an empty local mirror.
 *
 * Returns null for non-docker targets, for hosts that are not Windows, and for
 * containers that are not running (the overlay mount only exists while it runs),
 * so every caller can fall back to the mirror layout.
 * @param {string} targetId e.g. "docker:ubuntu26"
 * @param {string} remotePath directory inside the container
 */
async function dockerRealPath(targetId, remotePath) {
  if (!targetId.startsWith('docker:')) return null
  const container = targetId.slice('docker:'.length)
  if (container === '') return null
  const unc = await containerRootUnc(container)
  if (unc === null) return null
  return containerUncPath(unc, remotePath)
}

/**
 * Leave a `.dsh-docker.json` marker inside the workspace directory of the
 * container so `@lylgj/dsh-terminal` still knows the workspace is a container:
 * without it the host would treat the 9p path as a plain WSL directory and try
 * to launch `bash` in the `docker-desktop` distribution (which has none).
 *
 * The marker lives in the workspace directory itself, not at the container root:
 * two workspaces of the same container then each carry their own `path` and
 * cannot overwrite each other. DSH's file browser hides dotfiles, so it stays
 * out of the way; the terminal plugin finds it by walking up from the cwd.
 * @param {string} targetId e.g. "docker:ubuntu26"
 * @param {string} remotePath directory inside the container
 * @param {string} [dir] already-resolved Windows directory, to avoid a second
 *   `docker inspect` round trip
 */
async function writeContainerMarker(targetId, remotePath, dir) {
  if (!targetId.startsWith('docker:')) return
  const container = targetId.slice('docker:'.length)
  if (container === '') return
  const target = typeof dir === 'string' && dir !== '' ? dir : await dockerRealPath(targetId, remotePath)
  if (target === null) return
  const marker = { container, path: typeof remotePath === 'string' ? remotePath : '' }
  try {
    await writeFile(join(target, '.dsh-docker.json'), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
  } catch {
    /* read-only path: the workspace still opens, only the host's own terminal
       loses its container hint. */
  }
}

/** Entries a tree listing may return before it is marked truncated. */
const TREE_LIMIT = 2000
/** An editor buffer has to fit in memory and in one HTTP response. */
const READ_MAX_BYTES = 4 * 1024 * 1024

function toEntry(entry, backend, dir) {
  return {
    name: entry.name,
    path: backend.join(dir, entry.name),
    type: entry.type,
    size: entry.size ?? 0,
    mtime: entry.mtime ?? null,
  }
}

/** Directory entries first, then files, each by name. */
function sortEntries(entries) {
  return entries.sort((a, b) => {
    if (a.type === 'dir' && b.type !== 'dir') return -1
    if (b.type === 'dir' && a.type !== 'dir') return 1
    return a.name.localeCompare(b.name)
  })
}

/** `\\wsl.localhost\<distro>\home\me\project` for a POSIX path inside a distro. */
function wslUncPath(distro, posixPath) {
  const tail = posixPath.replace(/^\/+/, '').replace(/\/+/g, '\\')
  return `\\\\wsl.localhost\\${distro}\\${tail}`
}

function profileAlias(value) {
  const alias = String(value).trim()
  // Any script is fine: the alias is an identifier inside this plugin (a target
  // id, a state key), never a `Host` line written back to ~/.ssh/config, so
  // 「云服务器」 is as workable as `prod-1`. Only what would break the target id
  // (`ssh:<alias>`), the secrets key or a file name stays out: spaces, colons,
  // slashes and control characters.
  if (!/^[\p{L}\p{N}._-]{1,64}$/u.test(alias)) {
    throw new Error(
      'remote: alias must be 1-64 letters (any language), digits, dot, dash or underscore — no spaces, colons or slashes',
    )
  }
  return alias
}

/** `~/.ssh/id_rsa`, typed by hand, expanded against the host's home directory. */
function expandHome(value) {
  if (!/^~(?=[\\/]|$)/.test(value)) return value
  return join(homedir(), value.slice(1).replace(/^[\\/]+/, ''))
}

export function createApi({ registry }) {
  const forwards = new Map()
  let forwardCounter = 0

  /** `{ target }` or `{ workspace }` plus a scope-relative path. */
  async function tree(args) {
    const scope = await resolveScope(registry, args)
    const path = resolvePath(scope.backend, scope, args)
    const result = await scope.backend.list({ path, limit: TREE_LIMIT })
    return {
      path,
      base: scope.base ?? null,
      entries: sortEntries(result.entries).map((entry) => toEntry(entry, scope.backend, path)),
      truncated: result.truncated === true,
    }
  }

  async function home(args) {
    const backend = await registry.backend(requireString(args, 'target'))
    return { home: await backend.home() }
  }

  /**
   * Mount points a file picker can start from. On Windows `os.homedir()` is
   * whatever the host process was handed, which inside the desktop app can be
   * the DSH profile directory rather than the user's home, so the picker also
   * needs a way to reach the other drives.
   */
  async function roots() {
    if (process.platform !== 'win32') return [{ label: '/', path: '/' }]
    const found = []
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const path = `${letter}:\\`
      try {
        await access(path)
        found.push({ label: path, path })
      } catch {
        // no such drive
      }
    }
    return found
  }

  async function read(args) {
    const scope = await resolveScope(registry, args)
    const path = resolvePath(scope.backend, scope, args)
    const stat = await scope.backend.stat({ path })
    if (stat.type !== 'file') throw new Error(`remote: ${path} is not a regular file`)
    if (stat.size > READ_MAX_BYTES) {
      throw new Error(`remote: ${path} is ${stat.size} bytes, over the ${READ_MAX_BYTES} byte editor limit`)
    }
    const text = await scope.backend.read({ path, maxBytes: READ_MAX_BYTES })
    return { path, text, size: stat.size, mtime: stat.mtime ?? null }
  }

  async function write(args) {
    const scope = await resolveScope(registry, args)
    const path = resolvePath(scope.backend, scope, args)
    const data = typeof args.data === 'string' ? args.data : ''
    const { bytes } = await scope.backend.write({ path, data })
    return { path, bytes }
  }

  async function stat(args) {
    const scope = await resolveScope(registry, args)
    const path = resolvePath(scope.backend, scope, args)
    const result = await scope.backend.stat({ path })
    return { path, ...result }
  }

  async function exec(args) {    const scope = await resolveScope(registry, args)
    const workdir = typeof args.workdir === 'string' && args.workdir !== '' ? args.workdir : scope.base
    const result = await scope.backend.exec({
      command: requireString(args, 'command'),
      workdir,
      timeoutMs: Number.isFinite(args.timeoutMs) ? Math.max(1000, Math.trunc(args.timeoutMs)) : 120_000,
    })
    return result
  }

  /**
   * Create a directory (parents included). The workspace view calls this for
   * "new folder" in the tree.
   */
  async function mkdir(args) {
    const scope = await resolveScope(registry, args)
    const path = resolvePath(scope.backend, scope, args)
    if (typeof scope.backend.mkdir !== 'function') throw new Error('remote: this target cannot create directories')
    return await scope.backend.mkdir({ path })
  }

  async function remove(args) {
    const scope = await resolveScope(registry, args)
    const path = resolvePath(scope.backend, scope, args)
    if (typeof scope.backend.remove !== 'function') throw new Error('remote: this target cannot delete files')
    return await scope.backend.remove({ path, recursive: args.recursive === true })
  }

  async function rename(args) {
    const scope = await resolveScope(registry, args)
    const from = resolvePath(scope.backend, scope, { path: requireString(args, 'from') })
    const to = resolvePath(scope.backend, scope, { path: requireString(args, 'to') })
    if (typeof scope.backend.rename !== 'function') throw new Error('remote: this target cannot rename files')
    return await scope.backend.rename({ from, to })
  }

  /**
   * Forward one remote port to a loopback URL on this machine.
   *
   * Only SSH targets can do this (the tunnel rides their ssh2 connection), and
   * the listener is bound to loopback only — the remote port is never exposed.
   */
  async function forward(args) {
    const targetId = requireString(args, 'target')
    const backend = await registry.backend(targetId)
    if (typeof backend.openTunnel !== 'function') {
      throw new Error('remote: port forwarding needs an SSH or daemon target')
    }
    const port = Number(args.port)
    const host = typeof args.host === 'string' && args.host !== '' ? args.host : '127.0.0.1'
    const tunnel = await backend.openTunnel({ host, port })
    const id = `fwd-${++forwardCounter}`
    forwards.set(id, { ...tunnel, target: targetId, remotePort: port })
    return { id, url: tunnel.url, port: tunnel.port, remotePort: port, target: targetId }
  }

  function closeForward(id) {
    const tunnel = forwards.get(id)
    if (tunnel === undefined) throw new Error(`remote: unknown forward ${JSON.stringify(id)}`)
    tunnel.close()
    forwards.delete(id)
    return { closed: id }
  }

  /** Every SSH host the panel may offer: `~/.ssh/config` first, then saved ones. */
  async function sshProfiles() {
    const state = await loadState()
    let config = []
    try {
      config = await readSshConfig()
    } catch {
      config = []
    }
    const known = new Set(config.map((profile) => profile.alias))
    return [
      ...config.map((profile) => ({ ...profile, source: 'config' })),
      ...state.profiles
        .filter((profile) => !known.has(profile.alias))
        .map((profile) => ({ ...profile, source: 'saved' })),
    ]
  }

  async function sshProfileAdd(args) {
    const alias = profileAlias(requireString(args, 'alias'))
    const hostname = String(requireString(args, 'hostname')).trim()
    if (!/^[A-Za-z0-9._:-]{1,255}$/.test(hostname)) throw new Error('remote: host must look like a host name or an IP address')
    const user = typeof args.user === 'string' && args.user.trim() !== '' ? args.user.trim() : undefined
    if (user !== undefined && !/^[A-Za-z0-9._-]{1,64}$/.test(user)) throw new Error('remote: user must look like a login name')
    let port
    if (args.port !== undefined && args.port !== null && args.port !== '') {
      port = Number(args.port)
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('remote: port must be between 1 and 65535')
    }
    const identityFile =
      typeof args.identityFile === 'string' && args.identityFile.trim() !== ''
        ? expandHome(args.identityFile.trim())
        : undefined
    const state = await loadState()
    if (state.profiles.some((profile) => profile.alias === alias)) {
      throw new Error(`remote: a saved profile named ${JSON.stringify(alias)} already exists`)
    }
    const profile = {
      alias,
      hostname,
      user,
      port,
      identityFiles: identityFile === undefined ? [] : [identityFile],
    }
    state.profiles.push(profile)
    await saveState(state)
    if (typeof args.password === 'string' && args.password !== '') await setPassword(profile, args.password)
    registry.refreshProfiles?.()
    return profile
  }

  async function sshProfileRemove(args) {
    const alias = requireString(args, 'alias')
    const state = await loadState()
    const profile = state.profiles.find((entry) => entry.alias === alias)
    if (profile === undefined) {
      // Nothing is written here, but the message must say where the host lives
      // instead of just "not found": a `~/.ssh/config` entry is not ours to edit.
      throw new Error(
        `remote: no saved profile named ${JSON.stringify(alias)} — hosts from ~/.ssh/config are edited in that file`,
      )
    }
    state.profiles = state.profiles.filter((entry) => entry.alias !== alias)
    await saveState(state)
    // A stored password outliving its host would silently authenticate the next
    // profile that happens to reuse the alias, so it goes with the entry.
    const secretRemoved = await removePassword(profile)
    registry.refreshProfiles?.()
    return { removed: alias, secretRemoved }
  }

  /**
   * Register a remote directory as a workspace and answer the local path a DSH
   * workspace can be opened on.
   *
   * WSL directories are real directories on this machine through the 9p share,
   * so the workspace points at the UNC path. SSH and Docker directories are not,
   * so the workspace opens on a local mirror directory instead, and the remote
   * path stays in the plugin state.
   */
  async function workspaceCreate(args) {
    const targetId = requireString(args, 'target')
    const backend = await registry.backend(targetId)
    const path = requireString(args, 'path')
    const stat = await backend.stat({ path })
    if (stat.type !== 'dir') throw new Error(`remote: workspace path is not a directory: ${path}`)
    const state = await loadState()
    const name =
      typeof args.name === 'string' && args.name !== ''
        ? args.name
        : path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'workspace'
    const id = makeWorkspaceId(name, state.workspaces)
    const kind = targetId.split(':')[0]
    // The mirror leaf is what the sidebar shows as the workspace title, so it is
    // the remote basename with no prefix. Uniqueness lives in the parent
    // directory, not the leaf, so two `src` on different hosts never collide.
    // A path with no basename (`~`, `/`) shows the target kind instead.
    const rawLeaf = leafNameFor(path, '')
    const leaf = makeMirrorLeaf(rawLeaf === '' || rawLeaf === '~' || rawLeaf === '.' ? kind : rawLeaf)

    let dshPath = path
    let localPath = null
    if (kind === 'wsl') {
      dshPath = wslUncPath(targetId.slice(4), path)
    } else if (kind === 'docker') {
      // A running Docker Desktop container has a Windows-reachable real path.
      const real = await dockerRealPath(targetId, path)
      if (real !== null) {
        await writeContainerMarker(targetId, path, real)
        dshPath = real
      } else {
        // Stopped container (or a non-Desktop daemon): keep the mirror fallback.
        localPath = await resolveMirrorDir(targetId, path, leaf)
        await fsMkdir(localPath, { recursive: true })
        dshPath = localPath
        await writeDockerMarker(localPath, targetId, path)
        await writeRemoteMarker(localPath, targetId, path)
      }
    } else if (kind !== 'local') {
      localPath = await resolveMirrorDir(targetId, path, leaf)
      await fsMkdir(localPath, { recursive: true })
      dshPath = localPath
      await writeDockerMarker(localPath, targetId, path)
      await writeRemoteMarker(localPath, targetId, path)
    }

    const workspace = {
      id,
      name,
      targetId,
      path,
      localPath,
      createdAt: new Date().toISOString(),
    }
    state.workspaces.push(workspace)
    await saveState(state)
    return { workspace, dshPath }
  }

  async function preparePath(args) {
    const targetId = requireString(args, 'target')
    const backend = await registry.backend(targetId)
    const path = requireString(args, 'path')
    const stat = await backend.stat({ path })
    if (stat.type !== 'dir') throw new Error(`remote: workspace path is not a directory: ${path}`)
    const kind = targetId.split(':')[0]
    if (kind === 'wsl') return { dshPath: wslUncPath(targetId.slice(4), path) }
    if (kind === 'local') return { dshPath: path }
    if (kind === 'docker') {
      // Prefer the container's real filesystem so the host's own file browser
      // shows real files. Only fall back to a mirror when it is unavailable.
      const real = await dockerRealPath(targetId, path)
      if (real !== null) {
        await writeContainerMarker(targetId, path, real)
        return { dshPath: real, real: true }
      }
    }
    // SSH, daemon, stopped Docker and non-Desktop Docker targets have no
    // Windows-resolvable path, so the host gets a local mirror directory; the
    // remote side stays canonical.
    const rawLeaf = leafNameFor(path, '')
    const leaf = makeMirrorLeaf(rawLeaf === '' || rawLeaf === '~' || rawLeaf === '.' ? kind : rawLeaf)
    const localPath = await resolveMirrorDir(targetId, path, leaf)
    await fsMkdir(localPath, { recursive: true })
    await writeDockerMarker(localPath, targetId, path)
    await writeRemoteMarker(localPath, targetId, path)
    return { dshPath: localPath }
  }

  return {
    targets: () => registry.listTargets(),
    workspaces: async () => (await loadState()).workspaces,
    settings: async () => (await loadState()).settings,
    'settings-set': async (args) => {
      const state = await loadState()
      const patch = args !== null && typeof args === 'object' ? args : {}
      const next = { ...state.settings }
      for (const key of ['takeOverFiles', 'takeOverTerminal', 'notify']) {
        if (typeof patch[key] === 'boolean') next[key] = patch[key]
      }
      state.settings = normalizeSettings(next)
      await saveState(state)
      return state.settings
    },
    forward,
    forwards: () =>
      Array.from(forwards, ([id, tunnel]) => ({
        id,
        url: tunnel.url,
        localPort: tunnel.port,
        remotePort: tunnel.remotePort,
        target: tunnel.target,
      })),
    'forward-close': (args) => closeForward(requireString(args, 'forward')),
    'ssh-profiles': () => sshProfiles(),
    'ssh-profile-add': (args) => sshProfileAdd(args),
    'ssh-profile-remove': (args) => sshProfileRemove(args),
    'workspace-create': (args) => workspaceCreate(args),
    'prepare-path': (args) => preparePath(args),

    dispose: () => {
      for (const tunnel of forwards.values()) {
        try {
          tunnel.close()
        } catch {
          // already closed
        }
      }
      forwards.clear()
    },

    'workspace-add': async (args) => {
      const targetId = requireString(args, 'target')
      const backend = await registry.backend(targetId)
      const path = requireString(args, 'path')
      const stat = await backend.stat({ path })
      if (stat.type !== 'dir') throw new Error(`remote: workspace path is not a directory: ${path}`)
      const state = await loadState()
      const name =
        typeof args.name === 'string' && args.name !== ''
          ? args.name
          : path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'workspace'
      const workspace = {
        id: makeWorkspaceId(name, state.workspaces),
        name,
        targetId,
        path,
        createdAt: new Date().toISOString(),
      }
      state.workspaces.push(workspace)
      await saveState(state)
      return workspace
    },

    'workspace-remove': async (args) => {
      const id = requireString(args, 'workspace')
      const state = await loadState()
      const before = state.workspaces.length
      state.workspaces = state.workspaces.filter((w) => w.id !== id)
      if (state.workspaces.length === before) throw new Error(`remote: unknown workspace ${JSON.stringify(id)}`)
      await saveState(state)
      return { removed: id }
    },

    tree,
    home,
    roots,
    read,
    write,
    stat,
    mkdir,
    remove,
    rename,
    exec,
  }
}
