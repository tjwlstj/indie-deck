// Preloaded before the compiled CLI. Permit only the bounded, local mod
// reservation names. Never forward an arbitrary handle, port or host.
export function restrictModListen(net, deny) {
  const listen = net.Server.prototype.listen;
  const prefix = process.platform === 'win32' ? '\\\\.\\pipe\\indiedeck-mod-'
    : process.platform === 'linux' ? '\0indiedeck-mod-' : undefined;
  net.Server.prototype.listen = function (options, callback) {
    const name = options?.path;
    if (!prefix || typeof name !== 'string' || !name.startsWith(prefix) ||
        !/^[0-9a-f]{32}-(?:[0-9]|[1-9]\d|[1-4]\d\d|50\d|51[01])$/.test(name.slice(prefix.length)) ||
        !options.exclusive || typeof callback !== 'function' || arguments.length !== 2 ||
        Object.keys(options).sort().join() !== 'exclusive,path') return deny();
    return listen.call(this, { path: name, exclusive: true }, callback);
  };
}

export const modListenGuard = block => '(' + restrictModListen.toString() + ')(net, ' + block + ');';
