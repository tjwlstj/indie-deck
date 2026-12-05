'use strict';
const fs = require('node:fs');

// temp passes the exact path it created and a Windows busy-retry count to
// both cleanup paths. No consumer of this scoped adapter requests a glob.
function removalOptions(options) {
  return { recursive: true, force: true, maxRetries: options.maxBusyTries };
}

function remove(target, options, callback) {
  fs.rm(target, removalOptions(options), callback);
}

remove.sync = (target, options) => fs.rmSync(target, removalOptions(options));
module.exports = remove;
