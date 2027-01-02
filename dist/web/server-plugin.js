import { createRequire as __cr } from "node:module";
const require = __cr(import.meta.url);
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __commonJS = (cb, mod) => function __require2() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// ../pi-multi-account/node_modules/graceful-fs/polyfills.js
var require_polyfills = __commonJS({
  "../pi-multi-account/node_modules/graceful-fs/polyfills.js"(exports, module) {
    var constants3 = __require("constants");
    var origCwd = process.cwd;
    var cwd = null;
    var platform = process.env.GRACEFUL_FS_PLATFORM || process.platform;
    process.cwd = function() {
      if (!cwd)
        cwd = origCwd.call(process);
      return cwd;
    };
    try {
      process.cwd();
    } catch (er) {
    }
    if (typeof process.chdir === "function") {
      chdir = process.chdir;
      process.chdir = function(d) {
        cwd = null;
        chdir.call(process, d);
      };
      if (Object.setPrototypeOf) Object.setPrototypeOf(process.chdir, chdir);
    }
    var chdir;
    module.exports = patch;
    function patch(fs) {
      if (constants3.hasOwnProperty("O_SYMLINK") && process.version.match(/^v0\.6\.[0-2]|^v0\.5\./)) {
        patchLchmod(fs);
      }
      if (!fs.lutimes) {
        patchLutimes(fs);
      }
      fs.chown = chownFix(fs.chown);
      fs.fchown = chownFix(fs.fchown);
      fs.lchown = chownFix(fs.lchown);
      fs.chmod = chmodFix(fs.chmod);
      fs.fchmod = chmodFix(fs.fchmod);
      fs.lchmod = chmodFix(fs.lchmod);
      fs.chownSync = chownFixSync(fs.chownSync);
      fs.fchownSync = chownFixSync(fs.fchownSync);
      fs.lchownSync = chownFixSync(fs.lchownSync);
      fs.chmodSync = chmodFixSync(fs.chmodSync);
      fs.fchmodSync = chmodFixSync(fs.fchmodSync);
      fs.lchmodSync = chmodFixSync(fs.lchmodSync);
      fs.stat = statFix(fs.stat);
      fs.fstat = statFix(fs.fstat);
      fs.lstat = statFix(fs.lstat);
      fs.statSync = statFixSync(fs.statSync);
      fs.fstatSync = statFixSync(fs.fstatSync);
      fs.lstatSync = statFixSync(fs.lstatSync);
      if (fs.chmod && !fs.lchmod) {
        fs.lchmod = function(path, mode, cb) {
          if (cb) process.nextTick(cb);
        };
        fs.lchmodSync = function() {
        };
      }
      if (fs.chown && !fs.lchown) {
        fs.lchown = function(path, uid, gid, cb) {
          if (cb) process.nextTick(cb);
        };
        fs.lchownSync = function() {
        };
      }
      if (platform === "win32") {
        fs.rename = typeof fs.rename !== "function" ? fs.rename : (function(fs$rename) {
          function rename(from, to, cb) {
            var start = Date.now();
            var backoff = 0;
            fs$rename(from, to, function CB(er) {
              if (er && (er.code === "EACCES" || er.code === "EPERM" || er.code === "EBUSY") && Date.now() - start < 6e4) {
                setTimeout(function() {
                  fs.stat(to, function(stater, st) {
                    if (stater && stater.code === "ENOENT")
                      fs$rename(from, to, CB);
                    else
                      cb(er);
                  });
                }, backoff);
                if (backoff < 100)
                  backoff += 10;
                return;
              }
              if (cb) cb(er);
            });
          }
          if (Object.setPrototypeOf) Object.setPrototypeOf(rename, fs$rename);
          return rename;
        })(fs.rename);
      }
      fs.read = typeof fs.read !== "function" ? fs.read : (function(fs$read) {
        function read(fd, buffer, offset, length, position, callback_) {
          var callback;
          if (callback_ && typeof callback_ === "function") {
            var eagCounter = 0;
            callback = function(er, _, __) {
              if (er && er.code === "EAGAIN" && eagCounter < 10) {
                eagCounter++;
                return fs$read.call(fs, fd, buffer, offset, length, position, callback);
              }
              callback_.apply(this, arguments);
            };
          }
          return fs$read.call(fs, fd, buffer, offset, length, position, callback);
        }
        if (Object.setPrototypeOf) Object.setPrototypeOf(read, fs$read);
        return read;
      })(fs.read);
      fs.readSync = typeof fs.readSync !== "function" ? fs.readSync : /* @__PURE__ */ (function(fs$readSync) {
        return function(fd, buffer, offset, length, position) {
          var eagCounter = 0;
          while (true) {
            try {
              return fs$readSync.call(fs, fd, buffer, offset, length, position);
            } catch (er) {
              if (er.code === "EAGAIN" && eagCounter < 10) {
                eagCounter++;
                continue;
              }
              throw er;
            }
          }
        };
      })(fs.readSync);
      function patchLchmod(fs2) {
        fs2.lchmod = function(path, mode, callback) {
          fs2.open(
            path,
            constants3.O_WRONLY | constants3.O_SYMLINK,
            mode,
            function(err, fd) {
              if (err) {
                if (callback) callback(err);
                return;
              }
              fs2.fchmod(fd, mode, function(err2) {
                fs2.close(fd, function(err22) {
                  if (callback) callback(err2 || err22);
                });
              });
            }
          );
        };
        fs2.lchmodSync = function(path, mode) {
          var fd = fs2.openSync(path, constants3.O_WRONLY | constants3.O_SYMLINK, mode);
          var threw = true;
          var ret;
          try {
            ret = fs2.fchmodSync(fd, mode);
            threw = false;
          } finally {
            if (threw) {
              try {
                fs2.closeSync(fd);
              } catch (er) {
              }
            } else {
              fs2.closeSync(fd);
            }
          }
          return ret;
        };
      }
      function patchLutimes(fs2) {
        if (constants3.hasOwnProperty("O_SYMLINK") && fs2.futimes) {
          fs2.lutimes = function(path, at, mt, cb) {
            fs2.open(path, constants3.O_SYMLINK, function(er, fd) {
              if (er) {
                if (cb) cb(er);
                return;
              }
              fs2.futimes(fd, at, mt, function(er2) {
                fs2.close(fd, function(er22) {
                  if (cb) cb(er2 || er22);
                });
              });
            });
          };
          fs2.lutimesSync = function(path, at, mt) {
            var fd = fs2.openSync(path, constants3.O_SYMLINK);
            var ret;
            var threw = true;
            try {
              ret = fs2.futimesSync(fd, at, mt);
              threw = false;
            } finally {
              if (threw) {
                try {
                  fs2.closeSync(fd);
                } catch (er) {
                }
              } else {
                fs2.closeSync(fd);
              }
            }
            return ret;
          };
        } else if (fs2.futimes) {
          fs2.lutimes = function(_a, _b, _c, cb) {
            if (cb) process.nextTick(cb);
          };
          fs2.lutimesSync = function() {
          };
        }
      }
      function chmodFix(orig) {
        if (!orig) return orig;
        return function(target, mode, cb) {
          return orig.call(fs, target, mode, function(er) {
            if (chownErOk(er)) er = null;
            if (cb) cb.apply(this, arguments);
          });
        };
      }
      function chmodFixSync(orig) {
        if (!orig) return orig;
        return function(target, mode) {
          try {
            return orig.call(fs, target, mode);
          } catch (er) {
            if (!chownErOk(er)) throw er;
          }
        };
      }
      function chownFix(orig) {
        if (!orig) return orig;
        return function(target, uid, gid, cb) {
          return orig.call(fs, target, uid, gid, function(er) {
            if (chownErOk(er)) er = null;
            if (cb) cb.apply(this, arguments);
          });
        };
      }
      function chownFixSync(orig) {
        if (!orig) return orig;
        return function(target, uid, gid) {
          try {
            return orig.call(fs, target, uid, gid);
          } catch (er) {
            if (!chownErOk(er)) throw er;
          }
        };
      }
      function statFix(orig) {
        if (!orig) return orig;
        return function(target, options, cb) {
          if (typeof options === "function") {
            cb = options;
            options = null;
          }
          function callback(er, stats) {
            if (stats) {
              if (stats.uid < 0) stats.uid += 4294967296;
              if (stats.gid < 0) stats.gid += 4294967296;
            }
            if (cb) cb.apply(this, arguments);
          }
          return options ? orig.call(fs, target, options, callback) : orig.call(fs, target, callback);
        };
      }
      function statFixSync(orig) {
        if (!orig) return orig;
        return function(target, options) {
          var stats = options ? orig.call(fs, target, options) : orig.call(fs, target);
          if (stats) {
            if (stats.uid < 0) stats.uid += 4294967296;
            if (stats.gid < 0) stats.gid += 4294967296;
          }
          return stats;
        };
      }
      function chownErOk(er) {
        if (!er)
          return true;
        if (er.code === "ENOSYS")
          return true;
        var nonroot = !process.getuid || process.getuid() !== 0;
        if (nonroot) {
          if (er.code === "EINVAL" || er.code === "EPERM")
            return true;
        }
        return false;
      }
    }
  }
});

// ../pi-multi-account/node_modules/graceful-fs/legacy-streams.js
var require_legacy_streams = __commonJS({
  "../pi-multi-account/node_modules/graceful-fs/legacy-streams.js"(exports, module) {
    var Stream = __require("stream").Stream;
    module.exports = legacy;
    function legacy(fs) {
      return {
        ReadStream,
        WriteStream
      };
      function ReadStream(path, options) {
        if (!(this instanceof ReadStream)) return new ReadStream(path, options);
        Stream.call(this);
        var self = this;
        this.path = path;
        this.fd = null;
        this.readable = true;
        this.paused = false;
        this.flags = "r";
        this.mode = 438;
        this.bufferSize = 64 * 1024;
        options = options || {};
        var keys = Object.keys(options);
        for (var index = 0, length = keys.length; index < length; index++) {
          var key = keys[index];
          this[key] = options[key];
        }
        if (this.encoding) this.setEncoding(this.encoding);
        if (this.start !== void 0) {
          if ("number" !== typeof this.start) {
            throw TypeError("start must be a Number");
          }
          if (this.end === void 0) {
            this.end = Infinity;
          } else if ("number" !== typeof this.end) {
            throw TypeError("end must be a Number");
          }
          if (this.start > this.end) {
            throw new Error("start must be <= end");
          }
          this.pos = this.start;
        }
        if (this.fd !== null) {
          process.nextTick(function() {
            self._read();
          });
          return;
        }
        fs.open(this.path, this.flags, this.mode, function(err, fd) {
          if (err) {
            self.emit("error", err);
            self.readable = false;
            return;
          }
          self.fd = fd;
          self.emit("open", fd);
          self._read();
        });
      }
      function WriteStream(path, options) {
        if (!(this instanceof WriteStream)) return new WriteStream(path, options);
        Stream.call(this);
        this.path = path;
        this.fd = null;
        this.writable = true;
        this.flags = "w";
        this.encoding = "binary";
        this.mode = 438;
        this.bytesWritten = 0;
        options = options || {};
        var keys = Object.keys(options);
        for (var index = 0, length = keys.length; index < length; index++) {
          var key = keys[index];
          this[key] = options[key];
        }
        if (this.start !== void 0) {
          if ("number" !== typeof this.start) {
            throw TypeError("start must be a Number");
          }
          if (this.start < 0) {
            throw new Error("start must be >= zero");
          }
          this.pos = this.start;
        }
        this.busy = false;
        this._queue = [];
        if (this.fd === null) {
          this._open = fs.open;
          this._queue.push([this._open, this.path, this.flags, this.mode, void 0]);
          this.flush();
        }
      }
    }
  }
});

// ../pi-multi-account/node_modules/graceful-fs/clone.js
var require_clone = __commonJS({
  "../pi-multi-account/node_modules/graceful-fs/clone.js"(exports, module) {
    "use strict";
    module.exports = clone;
    var getPrototypeOf = Object.getPrototypeOf || function(obj) {
      return obj.__proto__;
    };
    function clone(obj) {
      if (obj === null || typeof obj !== "object")
        return obj;
      if (obj instanceof Object)
        var copy = { __proto__: getPrototypeOf(obj) };
      else
        var copy = /* @__PURE__ */ Object.create(null);
      Object.getOwnPropertyNames(obj).forEach(function(key) {
        Object.defineProperty(copy, key, Object.getOwnPropertyDescriptor(obj, key));
      });
      return copy;
    }
  }
});

// ../pi-multi-account/node_modules/graceful-fs/graceful-fs.js
var require_graceful_fs = __commonJS({
  "../pi-multi-account/node_modules/graceful-fs/graceful-fs.js"(exports, module) {
    var fs = __require("fs");
    var polyfills = require_polyfills();
    var legacy = require_legacy_streams();
    var clone = require_clone();
    var util = __require("util");
    var gracefulQueue;
    var previousSymbol;
    if (typeof Symbol === "function" && typeof Symbol.for === "function") {
      gracefulQueue = /* @__PURE__ */ Symbol.for("graceful-fs.queue");
      previousSymbol = /* @__PURE__ */ Symbol.for("graceful-fs.previous");
    } else {
      gracefulQueue = "___graceful-fs.queue";
      previousSymbol = "___graceful-fs.previous";
    }
    function noop() {
    }
    function publishQueue(context, queue2) {
      Object.defineProperty(context, gracefulQueue, {
        get: function() {
          return queue2;
        }
      });
    }
    var debug = noop;
    if (util.debuglog)
      debug = util.debuglog("gfs4");
    else if (/\bgfs4\b/i.test(process.env.NODE_DEBUG || ""))
      debug = function() {
        var m = util.format.apply(util, arguments);
        m = "GFS4: " + m.split(/\n/).join("\nGFS4: ");
        console.error(m);
      };
    if (!fs[gracefulQueue]) {
      queue = global[gracefulQueue] || [];
      publishQueue(fs, queue);
      fs.close = (function(fs$close) {
        function close(fd, cb) {
          return fs$close.call(fs, fd, function(err) {
            if (!err) {
              resetQueue();
            }
            if (typeof cb === "function")
              cb.apply(this, arguments);
          });
        }
        Object.defineProperty(close, previousSymbol, {
          value: fs$close
        });
        return close;
      })(fs.close);
      fs.closeSync = (function(fs$closeSync) {
        function closeSync3(fd) {
          fs$closeSync.apply(fs, arguments);
          resetQueue();
        }
        Object.defineProperty(closeSync3, previousSymbol, {
          value: fs$closeSync
        });
        return closeSync3;
      })(fs.closeSync);
      if (/\bgfs4\b/i.test(process.env.NODE_DEBUG || "")) {
        process.on("exit", function() {
          debug(fs[gracefulQueue]);
          __require("assert").equal(fs[gracefulQueue].length, 0);
        });
      }
    }
    var queue;
    if (!global[gracefulQueue]) {
      publishQueue(global, fs[gracefulQueue]);
    }
    module.exports = patch(clone(fs));
    if (process.env.TEST_GRACEFUL_FS_GLOBAL_PATCH && !fs.__patched) {
      module.exports = patch(fs);
      fs.__patched = true;
    }
    function patch(fs2) {
      polyfills(fs2);
      fs2.gracefulify = patch;
      fs2.createReadStream = createReadStream;
      fs2.createWriteStream = createWriteStream;
      var fs$readFile = fs2.readFile;
      fs2.readFile = readFile;
      function readFile(path, options, cb) {
        if (typeof options === "function")
          cb = options, options = null;
        return go$readFile(path, options, cb);
        function go$readFile(path2, options2, cb2, startTime) {
          return fs$readFile(path2, options2, function(err) {
            if (err && (err.code === "EMFILE" || err.code === "ENFILE"))
              enqueue([go$readFile, [path2, options2, cb2], err, startTime || Date.now(), Date.now()]);
            else {
              if (typeof cb2 === "function")
                cb2.apply(this, arguments);
            }
          });
        }
      }
      var fs$writeFile = fs2.writeFile;
      fs2.writeFile = writeFile;
      function writeFile(path, data, options, cb) {
        if (typeof options === "function")
          cb = options, options = null;
        return go$writeFile(path, data, options, cb);
        function go$writeFile(path2, data2, options2, cb2, startTime) {
          return fs$writeFile(path2, data2, options2, function(err) {
            if (err && (err.code === "EMFILE" || err.code === "ENFILE"))
              enqueue([go$writeFile, [path2, data2, options2, cb2], err, startTime || Date.now(), Date.now()]);
            else {
              if (typeof cb2 === "function")
                cb2.apply(this, arguments);
            }
          });
        }
      }
      var fs$appendFile = fs2.appendFile;
      if (fs$appendFile)
        fs2.appendFile = appendFile;
      function appendFile(path, data, options, cb) {
        if (typeof options === "function")
          cb = options, options = null;
        return go$appendFile(path, data, options, cb);
        function go$appendFile(path2, data2, options2, cb2, startTime) {
          return fs$appendFile(path2, data2, options2, function(err) {
            if (err && (err.code === "EMFILE" || err.code === "ENFILE"))
              enqueue([go$appendFile, [path2, data2, options2, cb2], err, startTime || Date.now(), Date.now()]);
            else {
              if (typeof cb2 === "function")
                cb2.apply(this, arguments);
            }
          });
        }
      }
      var fs$copyFile = fs2.copyFile;
      if (fs$copyFile)
        fs2.copyFile = copyFile;
      function copyFile(src, dest, flags, cb) {
        if (typeof flags === "function") {
          cb = flags;
          flags = 0;
        }
        return go$copyFile(src, dest, flags, cb);
        function go$copyFile(src2, dest2, flags2, cb2, startTime) {
          return fs$copyFile(src2, dest2, flags2, function(err) {
            if (err && (err.code === "EMFILE" || err.code === "ENFILE"))
              enqueue([go$copyFile, [src2, dest2, flags2, cb2], err, startTime || Date.now(), Date.now()]);
            else {
              if (typeof cb2 === "function")
                cb2.apply(this, arguments);
            }
          });
        }
      }
      var fs$readdir = fs2.readdir;
      fs2.readdir = readdir;
      var noReaddirOptionVersions = /^v[0-5]\./;
      function readdir(path, options, cb) {
        if (typeof options === "function")
          cb = options, options = null;
        var go$readdir = noReaddirOptionVersions.test(process.version) ? function go$readdir2(path2, options2, cb2, startTime) {
          return fs$readdir(path2, fs$readdirCallback(
            path2,
            options2,
            cb2,
            startTime
          ));
        } : function go$readdir2(path2, options2, cb2, startTime) {
          return fs$readdir(path2, options2, fs$readdirCallback(
            path2,
            options2,
            cb2,
            startTime
          ));
        };
        return go$readdir(path, options, cb);
        function fs$readdirCallback(path2, options2, cb2, startTime) {
          return function(err, files) {
            if (err && (err.code === "EMFILE" || err.code === "ENFILE"))
              enqueue([
                go$readdir,
                [path2, options2, cb2],
                err,
                startTime || Date.now(),
                Date.now()
              ]);
            else {
              if (files && files.sort)
                files.sort();
              if (typeof cb2 === "function")
                cb2.call(this, err, files);
            }
          };
        }
      }
      if (process.version.substr(0, 4) === "v0.8") {
        var legStreams = legacy(fs2);
        ReadStream = legStreams.ReadStream;
        WriteStream = legStreams.WriteStream;
      }
      var fs$ReadStream = fs2.ReadStream;
      if (fs$ReadStream) {
        ReadStream.prototype = Object.create(fs$ReadStream.prototype);
        ReadStream.prototype.open = ReadStream$open;
      }
      var fs$WriteStream = fs2.WriteStream;
      if (fs$WriteStream) {
        WriteStream.prototype = Object.create(fs$WriteStream.prototype);
        WriteStream.prototype.open = WriteStream$open;
      }
      Object.defineProperty(fs2, "ReadStream", {
        get: function() {
          return ReadStream;
        },
        set: function(val) {
          ReadStream = val;
        },
        enumerable: true,
        configurable: true
      });
      Object.defineProperty(fs2, "WriteStream", {
        get: function() {
          return WriteStream;
        },
        set: function(val) {
          WriteStream = val;
        },
        enumerable: true,
        configurable: true
      });
      var FileReadStream = ReadStream;
      Object.defineProperty(fs2, "FileReadStream", {
        get: function() {
          return FileReadStream;
        },
        set: function(val) {
          FileReadStream = val;
        },
        enumerable: true,
        configurable: true
      });
      var FileWriteStream = WriteStream;
      Object.defineProperty(fs2, "FileWriteStream", {
        get: function() {
          return FileWriteStream;
        },
        set: function(val) {
          FileWriteStream = val;
        },
        enumerable: true,
        configurable: true
      });
      function ReadStream(path, options) {
        if (this instanceof ReadStream)
          return fs$ReadStream.apply(this, arguments), this;
        else
          return ReadStream.apply(Object.create(ReadStream.prototype), arguments);
      }
      function ReadStream$open() {
        var that = this;
        open2(that.path, that.flags, that.mode, function(err, fd) {
          if (err) {
            if (that.autoClose)
              that.destroy();
            that.emit("error", err);
          } else {
            that.fd = fd;
            that.emit("open", fd);
            that.read();
          }
        });
      }
      function WriteStream(path, options) {
        if (this instanceof WriteStream)
          return fs$WriteStream.apply(this, arguments), this;
        else
          return WriteStream.apply(Object.create(WriteStream.prototype), arguments);
      }
      function WriteStream$open() {
        var that = this;
        open2(that.path, that.flags, that.mode, function(err, fd) {
          if (err) {
            that.destroy();
            that.emit("error", err);
          } else {
            that.fd = fd;
            that.emit("open", fd);
          }
        });
      }
      function createReadStream(path, options) {
        return new fs2.ReadStream(path, options);
      }
      function createWriteStream(path, options) {
        return new fs2.WriteStream(path, options);
      }
      var fs$open = fs2.open;
      fs2.open = open2;
      function open2(path, flags, mode, cb) {
        if (typeof mode === "function")
          cb = mode, mode = null;
        return go$open(path, flags, mode, cb);
        function go$open(path2, flags2, mode2, cb2, startTime) {
          return fs$open(path2, flags2, mode2, function(err, fd) {
            if (err && (err.code === "EMFILE" || err.code === "ENFILE"))
              enqueue([go$open, [path2, flags2, mode2, cb2], err, startTime || Date.now(), Date.now()]);
            else {
              if (typeof cb2 === "function")
                cb2.apply(this, arguments);
            }
          });
        }
      }
      return fs2;
    }
    function enqueue(elem) {
      debug("ENQUEUE", elem[0].name, elem[1]);
      fs[gracefulQueue].push(elem);
      retry();
    }
    var retryTimer;
    function resetQueue() {
      var now = Date.now();
      for (var i = 0; i < fs[gracefulQueue].length; ++i) {
        if (fs[gracefulQueue][i].length > 2) {
          fs[gracefulQueue][i][3] = now;
          fs[gracefulQueue][i][4] = now;
        }
      }
      retry();
    }
    function retry() {
      clearTimeout(retryTimer);
      retryTimer = void 0;
      if (fs[gracefulQueue].length === 0)
        return;
      var elem = fs[gracefulQueue].shift();
      var fn = elem[0];
      var args = elem[1];
      var err = elem[2];
      var startTime = elem[3];
      var lastTime = elem[4];
      if (startTime === void 0) {
        debug("RETRY", fn.name, args);
        fn.apply(null, args);
      } else if (Date.now() - startTime >= 6e4) {
        debug("TIMEOUT", fn.name, args);
        var cb = args.pop();
        if (typeof cb === "function")
          cb.call(null, err);
      } else {
        var sinceAttempt = Date.now() - lastTime;
        var sinceStart = Math.max(lastTime - startTime, 1);
        var desiredDelay = Math.min(sinceStart * 1.2, 100);
        if (sinceAttempt >= desiredDelay) {
          debug("RETRY", fn.name, args);
          fn.apply(null, args.concat([startTime]));
        } else {
          fs[gracefulQueue].push(elem);
        }
      }
      if (retryTimer === void 0) {
        retryTimer = setTimeout(retry, 0);
      }
    }
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/node_modules/retry/lib/retry_operation.js
var require_retry_operation = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/node_modules/retry/lib/retry_operation.js"(exports, module) {
    function RetryOperation(timeouts, options) {
      if (typeof options === "boolean") {
        options = { forever: options };
      }
      this._originalTimeouts = JSON.parse(JSON.stringify(timeouts));
      this._timeouts = timeouts;
      this._options = options || {};
      this._maxRetryTime = options && options.maxRetryTime || Infinity;
      this._fn = null;
      this._errors = [];
      this._attempts = 1;
      this._operationTimeout = null;
      this._operationTimeoutCb = null;
      this._timeout = null;
      this._operationStart = null;
      if (this._options.forever) {
        this._cachedTimeouts = this._timeouts.slice(0);
      }
    }
    module.exports = RetryOperation;
    RetryOperation.prototype.reset = function() {
      this._attempts = 1;
      this._timeouts = this._originalTimeouts;
    };
    RetryOperation.prototype.stop = function() {
      if (this._timeout) {
        clearTimeout(this._timeout);
      }
      this._timeouts = [];
      this._cachedTimeouts = null;
    };
    RetryOperation.prototype.retry = function(err) {
      if (this._timeout) {
        clearTimeout(this._timeout);
      }
      if (!err) {
        return false;
      }
      var currentTime = (/* @__PURE__ */ new Date()).getTime();
      if (err && currentTime - this._operationStart >= this._maxRetryTime) {
        this._errors.unshift(new Error("RetryOperation timeout occurred"));
        return false;
      }
      this._errors.push(err);
      var timeout = this._timeouts.shift();
      if (timeout === void 0) {
        if (this._cachedTimeouts) {
          this._errors.splice(this._errors.length - 1, this._errors.length);
          this._timeouts = this._cachedTimeouts.slice(0);
          timeout = this._timeouts.shift();
        } else {
          return false;
        }
      }
      var self = this;
      var timer = setTimeout(function() {
        self._attempts++;
        if (self._operationTimeoutCb) {
          self._timeout = setTimeout(function() {
            self._operationTimeoutCb(self._attempts);
          }, self._operationTimeout);
          if (self._options.unref) {
            self._timeout.unref();
          }
        }
        self._fn(self._attempts);
      }, timeout);
      if (this._options.unref) {
        timer.unref();
      }
      return true;
    };
    RetryOperation.prototype.attempt = function(fn, timeoutOps) {
      this._fn = fn;
      if (timeoutOps) {
        if (timeoutOps.timeout) {
          this._operationTimeout = timeoutOps.timeout;
        }
        if (timeoutOps.cb) {
          this._operationTimeoutCb = timeoutOps.cb;
        }
      }
      var self = this;
      if (this._operationTimeoutCb) {
        this._timeout = setTimeout(function() {
          self._operationTimeoutCb();
        }, self._operationTimeout);
      }
      this._operationStart = (/* @__PURE__ */ new Date()).getTime();
      this._fn(this._attempts);
    };
    RetryOperation.prototype.try = function(fn) {
      console.log("Using RetryOperation.try() is deprecated");
      this.attempt(fn);
    };
    RetryOperation.prototype.start = function(fn) {
      console.log("Using RetryOperation.start() is deprecated");
      this.attempt(fn);
    };
    RetryOperation.prototype.start = RetryOperation.prototype.try;
    RetryOperation.prototype.errors = function() {
      return this._errors;
    };
    RetryOperation.prototype.attempts = function() {
      return this._attempts;
    };
    RetryOperation.prototype.mainError = function() {
      if (this._errors.length === 0) {
        return null;
      }
      var counts = {};
      var mainError = null;
      var mainErrorCount = 0;
      for (var i = 0; i < this._errors.length; i++) {
        var error = this._errors[i];
        var message = error.message;
        var count = (counts[message] || 0) + 1;
        counts[message] = count;
        if (count >= mainErrorCount) {
          mainError = error;
          mainErrorCount = count;
        }
      }
      return mainError;
    };
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/node_modules/retry/lib/retry.js
var require_retry = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/node_modules/retry/lib/retry.js"(exports) {
    var RetryOperation = require_retry_operation();
    exports.operation = function(options) {
      var timeouts = exports.timeouts(options);
      return new RetryOperation(timeouts, {
        forever: options && options.forever,
        unref: options && options.unref,
        maxRetryTime: options && options.maxRetryTime
      });
    };
    exports.timeouts = function(options) {
      if (options instanceof Array) {
        return [].concat(options);
      }
      var opts = {
        retries: 10,
        factor: 2,
        minTimeout: 1 * 1e3,
        maxTimeout: Infinity,
        randomize: false
      };
      for (var key in options) {
        opts[key] = options[key];
      }
      if (opts.minTimeout > opts.maxTimeout) {
        throw new Error("minTimeout is greater than maxTimeout");
      }
      var timeouts = [];
      for (var i = 0; i < opts.retries; i++) {
        timeouts.push(this.createTimeout(i, opts));
      }
      if (options && options.forever && !timeouts.length) {
        timeouts.push(this.createTimeout(i, opts));
      }
      timeouts.sort(function(a, b) {
        return a - b;
      });
      return timeouts;
    };
    exports.createTimeout = function(attempt, opts) {
      var random = opts.randomize ? Math.random() + 1 : 1;
      var timeout = Math.round(random * opts.minTimeout * Math.pow(opts.factor, attempt));
      timeout = Math.min(timeout, opts.maxTimeout);
      return timeout;
    };
    exports.wrap = function(obj, options, methods) {
      if (options instanceof Array) {
        methods = options;
        options = null;
      }
      if (!methods) {
        methods = [];
        for (var key in obj) {
          if (typeof obj[key] === "function") {
            methods.push(key);
          }
        }
      }
      for (var i = 0; i < methods.length; i++) {
        var method = methods[i];
        var original = obj[method];
        obj[method] = function retryWrapper(original2) {
          var op = exports.operation(options);
          var args = Array.prototype.slice.call(arguments, 1);
          var callback = args.pop();
          args.push(function(err) {
            if (op.retry(err)) {
              return;
            }
            if (err) {
              arguments[0] = op.mainError();
            }
            callback.apply(this, arguments);
          });
          op.attempt(function() {
            original2.apply(obj, args);
          });
        }.bind(obj, original);
        obj[method].options = options;
      }
    };
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/node_modules/retry/index.js
var require_retry2 = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/node_modules/retry/index.js"(exports, module) {
    module.exports = require_retry();
  }
});

// ../pi-multi-account/node_modules/signal-exit/signals.js
var require_signals = __commonJS({
  "../pi-multi-account/node_modules/signal-exit/signals.js"(exports, module) {
    module.exports = [
      "SIGABRT",
      "SIGALRM",
      "SIGHUP",
      "SIGINT",
      "SIGTERM"
    ];
    if (process.platform !== "win32") {
      module.exports.push(
        "SIGVTALRM",
        "SIGXCPU",
        "SIGXFSZ",
        "SIGUSR2",
        "SIGTRAP",
        "SIGSYS",
        "SIGQUIT",
        "SIGIOT"
        // should detect profiler and enable/disable accordingly.
        // see #21
        // 'SIGPROF'
      );
    }
    if (process.platform === "linux") {
      module.exports.push(
        "SIGIO",
        "SIGPOLL",
        "SIGPWR",
        "SIGSTKFLT",
        "SIGUNUSED"
      );
    }
  }
});

// ../pi-multi-account/node_modules/signal-exit/index.js
var require_signal_exit = __commonJS({
  "../pi-multi-account/node_modules/signal-exit/index.js"(exports, module) {
    var process2 = global.process;
    var processOk = function(process3) {
      return process3 && typeof process3 === "object" && typeof process3.removeListener === "function" && typeof process3.emit === "function" && typeof process3.reallyExit === "function" && typeof process3.listeners === "function" && typeof process3.kill === "function" && typeof process3.pid === "number" && typeof process3.on === "function";
    };
    if (!processOk(process2)) {
      module.exports = function() {
        return function() {
        };
      };
    } else {
      assert = __require("assert");
      signals = require_signals();
      isWin = /^win/i.test(process2.platform);
      EE = __require("events");
      if (typeof EE !== "function") {
        EE = EE.EventEmitter;
      }
      if (process2.__signal_exit_emitter__) {
        emitter = process2.__signal_exit_emitter__;
      } else {
        emitter = process2.__signal_exit_emitter__ = new EE();
        emitter.count = 0;
        emitter.emitted = {};
      }
      if (!emitter.infinite) {
        emitter.setMaxListeners(Infinity);
        emitter.infinite = true;
      }
      module.exports = function(cb, opts) {
        if (!processOk(global.process)) {
          return function() {
          };
        }
        assert.equal(typeof cb, "function", "a callback must be provided for exit handler");
        if (loaded === false) {
          load();
        }
        var ev = "exit";
        if (opts && opts.alwaysLast) {
          ev = "afterexit";
        }
        var remove = function() {
          emitter.removeListener(ev, cb);
          if (emitter.listeners("exit").length === 0 && emitter.listeners("afterexit").length === 0) {
            unload();
          }
        };
        emitter.on(ev, cb);
        return remove;
      };
      unload = function unload2() {
        if (!loaded || !processOk(global.process)) {
          return;
        }
        loaded = false;
        signals.forEach(function(sig) {
          try {
            process2.removeListener(sig, sigListeners[sig]);
          } catch (er) {
          }
        });
        process2.emit = originalProcessEmit;
        process2.reallyExit = originalProcessReallyExit;
        emitter.count -= 1;
      };
      module.exports.unload = unload;
      emit = function emit2(event, code, signal) {
        if (emitter.emitted[event]) {
          return;
        }
        emitter.emitted[event] = true;
        emitter.emit(event, code, signal);
      };
      sigListeners = {};
      signals.forEach(function(sig) {
        sigListeners[sig] = function listener() {
          if (!processOk(global.process)) {
            return;
          }
          var listeners = process2.listeners(sig);
          if (listeners.length === emitter.count) {
            unload();
            emit("exit", null, sig);
            emit("afterexit", null, sig);
            if (isWin && sig === "SIGHUP") {
              sig = "SIGINT";
            }
            process2.kill(process2.pid, sig);
          }
        };
      });
      module.exports.signals = function() {
        return signals;
      };
      loaded = false;
      load = function load2() {
        if (loaded || !processOk(global.process)) {
          return;
        }
        loaded = true;
        emitter.count += 1;
        signals = signals.filter(function(sig) {
          try {
            process2.on(sig, sigListeners[sig]);
            return true;
          } catch (er) {
            return false;
          }
        });
        process2.emit = processEmit;
        process2.reallyExit = processReallyExit;
      };
      module.exports.load = load;
      originalProcessReallyExit = process2.reallyExit;
      processReallyExit = function processReallyExit2(code) {
        if (!processOk(global.process)) {
          return;
        }
        process2.exitCode = code || /* istanbul ignore next */
        0;
        emit("exit", process2.exitCode, null);
        emit("afterexit", process2.exitCode, null);
        originalProcessReallyExit.call(process2, process2.exitCode);
      };
      originalProcessEmit = process2.emit;
      processEmit = function processEmit2(ev, arg) {
        if (ev === "exit" && processOk(global.process)) {
          if (arg !== void 0) {
            process2.exitCode = arg;
          }
          var ret = originalProcessEmit.apply(this, arguments);
          emit("exit", process2.exitCode, null);
          emit("afterexit", process2.exitCode, null);
          return ret;
        } else {
          return originalProcessEmit.apply(this, arguments);
        }
      };
    }
    var assert;
    var signals;
    var isWin;
    var EE;
    var emitter;
    var unload;
    var emit;
    var sigListeners;
    var loaded;
    var load;
    var originalProcessReallyExit;
    var processReallyExit;
    var originalProcessEmit;
    var processEmit;
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/lib/mtime-precision.js
var require_mtime_precision = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/lib/mtime-precision.js"(exports, module) {
    "use strict";
    var cacheSymbol = /* @__PURE__ */ Symbol();
    function probe(file, fs, callback) {
      const cachedPrecision = fs[cacheSymbol];
      if (cachedPrecision) {
        return fs.stat(file, (err, stat2) => {
          if (err) {
            return callback(err);
          }
          callback(null, stat2.mtime, cachedPrecision);
        });
      }
      const mtime = new Date(Math.ceil(Date.now() / 1e3) * 1e3 + 5);
      fs.utimes(file, mtime, mtime, (err) => {
        if (err) {
          return callback(err);
        }
        fs.stat(file, (err2, stat2) => {
          if (err2) {
            return callback(err2);
          }
          const precision = stat2.mtime.getTime() % 1e3 === 0 ? "s" : "ms";
          Object.defineProperty(fs, cacheSymbol, { value: precision });
          callback(null, stat2.mtime, precision);
        });
      });
    }
    function getMtime(precision) {
      let now = Date.now();
      if (precision === "s") {
        now = Math.ceil(now / 1e3) * 1e3;
      }
      return new Date(now);
    }
    module.exports.probe = probe;
    module.exports.getMtime = getMtime;
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/lib/lockfile.js
var require_lockfile = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/lib/lockfile.js"(exports, module) {
    "use strict";
    var path = __require("path");
    var fs = require_graceful_fs();
    var retry = require_retry2();
    var onExit = require_signal_exit();
    var mtimePrecision = require_mtime_precision();
    var locks = {};
    function getLockFile(file, options) {
      return options.lockfilePath || `${file}.lock`;
    }
    function resolveCanonicalPath(file, options, callback) {
      if (!options.realpath) {
        return callback(null, path.resolve(file));
      }
      options.fs.realpath(file, callback);
    }
    function acquireLock(file, options, callback) {
      const lockfilePath = getLockFile(file, options);
      options.fs.mkdir(lockfilePath, (err) => {
        if (!err) {
          return mtimePrecision.probe(lockfilePath, options.fs, (err2, mtime, mtimePrecision2) => {
            if (err2) {
              options.fs.rmdir(lockfilePath, () => {
              });
              return callback(err2);
            }
            callback(null, mtime, mtimePrecision2);
          });
        }
        if (err.code !== "EEXIST") {
          return callback(err);
        }
        if (options.stale <= 0) {
          return callback(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file }));
        }
        options.fs.stat(lockfilePath, (err2, stat2) => {
          if (err2) {
            if (err2.code === "ENOENT") {
              return acquireLock(file, { ...options, stale: 0 }, callback);
            }
            return callback(err2);
          }
          if (!isLockStale(stat2, options)) {
            return callback(Object.assign(new Error("Lock file is already being held"), { code: "ELOCKED", file }));
          }
          removeLock(file, options, (err3) => {
            if (err3) {
              return callback(err3);
            }
            acquireLock(file, { ...options, stale: 0 }, callback);
          });
        });
      });
    }
    function isLockStale(stat2, options) {
      return stat2.mtime.getTime() < Date.now() - options.stale;
    }
    function removeLock(file, options, callback) {
      options.fs.rmdir(getLockFile(file, options), (err) => {
        if (err && err.code !== "ENOENT") {
          return callback(err);
        }
        callback();
      });
    }
    function updateLock(file, options) {
      const lock2 = locks[file];
      if (lock2.updateTimeout) {
        return;
      }
      lock2.updateDelay = lock2.updateDelay || options.update;
      lock2.updateTimeout = setTimeout(() => {
        lock2.updateTimeout = null;
        options.fs.stat(lock2.lockfilePath, (err, stat2) => {
          const isOverThreshold = lock2.lastUpdate + options.stale < Date.now();
          if (err) {
            if (err.code === "ENOENT" || isOverThreshold) {
              return setLockAsCompromised(file, lock2, Object.assign(err, { code: "ECOMPROMISED" }));
            }
            lock2.updateDelay = 1e3;
            return updateLock(file, options);
          }
          const isMtimeOurs = lock2.mtime.getTime() === stat2.mtime.getTime();
          if (!isMtimeOurs) {
            return setLockAsCompromised(
              file,
              lock2,
              Object.assign(
                new Error("Unable to update lock within the stale threshold"),
                { code: "ECOMPROMISED" }
              )
            );
          }
          const mtime = mtimePrecision.getMtime(lock2.mtimePrecision);
          options.fs.utimes(lock2.lockfilePath, mtime, mtime, (err2) => {
            const isOverThreshold2 = lock2.lastUpdate + options.stale < Date.now();
            if (lock2.released) {
              return;
            }
            if (err2) {
              if (err2.code === "ENOENT" || isOverThreshold2) {
                return setLockAsCompromised(file, lock2, Object.assign(err2, { code: "ECOMPROMISED" }));
              }
              lock2.updateDelay = 1e3;
              return updateLock(file, options);
            }
            lock2.mtime = mtime;
            lock2.lastUpdate = Date.now();
            lock2.updateDelay = null;
            updateLock(file, options);
          });
        });
      }, lock2.updateDelay);
      if (lock2.updateTimeout.unref) {
        lock2.updateTimeout.unref();
      }
    }
    function setLockAsCompromised(file, lock2, err) {
      lock2.released = true;
      if (lock2.updateTimeout) {
        clearTimeout(lock2.updateTimeout);
      }
      if (locks[file] === lock2) {
        delete locks[file];
      }
      lock2.options.onCompromised(err);
    }
    function lock(file, options, callback) {
      options = {
        stale: 1e4,
        update: null,
        realpath: true,
        retries: 0,
        fs,
        onCompromised: (err) => {
          throw err;
        },
        ...options
      };
      options.retries = options.retries || 0;
      options.retries = typeof options.retries === "number" ? { retries: options.retries } : options.retries;
      options.stale = Math.max(options.stale || 0, 2e3);
      options.update = options.update == null ? options.stale / 2 : options.update || 0;
      options.update = Math.max(Math.min(options.update, options.stale / 2), 1e3);
      resolveCanonicalPath(file, options, (err, file2) => {
        if (err) {
          return callback(err);
        }
        const operation = retry.operation(options.retries);
        operation.attempt(() => {
          acquireLock(file2, options, (err2, mtime, mtimePrecision2) => {
            if (operation.retry(err2)) {
              return;
            }
            if (err2) {
              return callback(operation.mainError());
            }
            const lock2 = locks[file2] = {
              lockfilePath: getLockFile(file2, options),
              mtime,
              mtimePrecision: mtimePrecision2,
              options,
              lastUpdate: Date.now()
            };
            updateLock(file2, options);
            callback(null, (releasedCallback) => {
              if (lock2.released) {
                return releasedCallback && releasedCallback(Object.assign(new Error("Lock is already released"), { code: "ERELEASED" }));
              }
              unlock(file2, { ...options, realpath: false }, releasedCallback);
            });
          });
        });
      });
    }
    function unlock(file, options, callback) {
      options = {
        fs,
        realpath: true,
        ...options
      };
      resolveCanonicalPath(file, options, (err, file2) => {
        if (err) {
          return callback(err);
        }
        const lock2 = locks[file2];
        if (!lock2) {
          return callback(Object.assign(new Error("Lock is not acquired/owned by you"), { code: "ENOTACQUIRED" }));
        }
        lock2.updateTimeout && clearTimeout(lock2.updateTimeout);
        lock2.released = true;
        delete locks[file2];
        removeLock(file2, options, callback);
      });
    }
    function check(file, options, callback) {
      options = {
        stale: 1e4,
        realpath: true,
        fs,
        ...options
      };
      options.stale = Math.max(options.stale || 0, 2e3);
      resolveCanonicalPath(file, options, (err, file2) => {
        if (err) {
          return callback(err);
        }
        options.fs.stat(getLockFile(file2, options), (err2, stat2) => {
          if (err2) {
            return err2.code === "ENOENT" ? callback(null, false) : callback(err2);
          }
          return callback(null, !isLockStale(stat2, options));
        });
      });
    }
    function getLocks() {
      return locks;
    }
    onExit(() => {
      for (const file in locks) {
        const options = locks[file].options;
        try {
          options.fs.rmdirSync(getLockFile(file, options));
        } catch (e) {
        }
      }
    });
    module.exports.lock = lock;
    module.exports.unlock = unlock;
    module.exports.check = check;
    module.exports.getLocks = getLocks;
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/lib/adapter.js
var require_adapter = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/lib/adapter.js"(exports, module) {
    "use strict";
    var fs = require_graceful_fs();
    function createSyncFs(fs2) {
      const methods = ["mkdir", "realpath", "stat", "rmdir", "utimes"];
      const newFs = { ...fs2 };
      methods.forEach((method) => {
        newFs[method] = (...args) => {
          const callback = args.pop();
          let ret;
          try {
            ret = fs2[`${method}Sync`](...args);
          } catch (err) {
            return callback(err);
          }
          callback(null, ret);
        };
      });
      return newFs;
    }
    function toPromise(method) {
      return (...args) => new Promise((resolve, reject) => {
        args.push((err, result) => {
          if (err) {
            reject(err);
          } else {
            resolve(result);
          }
        });
        method(...args);
      });
    }
    function toSync(method) {
      return (...args) => {
        let err;
        let result;
        args.push((_err, _result) => {
          err = _err;
          result = _result;
        });
        method(...args);
        if (err) {
          throw err;
        }
        return result;
      };
    }
    function toSyncOptions(options) {
      options = { ...options };
      options.fs = createSyncFs(options.fs || fs);
      if (typeof options.retries === "number" && options.retries > 0 || options.retries && typeof options.retries.retries === "number" && options.retries.retries > 0) {
        throw Object.assign(new Error("Cannot use retries with the sync api"), { code: "ESYNC" });
      }
      return options;
    }
    module.exports = {
      toPromise,
      toSync,
      toSyncOptions
    };
  }
});

// ../pi-multi-account/node_modules/proper-lockfile/index.js
var require_proper_lockfile = __commonJS({
  "../pi-multi-account/node_modules/proper-lockfile/index.js"(exports, module) {
    "use strict";
    var lockfile2 = require_lockfile();
    var { toPromise, toSync, toSyncOptions } = require_adapter();
    async function lock(file, options) {
      const release = await toPromise(lockfile2.lock)(file, options);
      return toPromise(release);
    }
    function lockSync(file, options) {
      const release = toSync(lockfile2.lock)(file, toSyncOptions(options));
      return toSync(release);
    }
    function unlock(file, options) {
      return toPromise(lockfile2.unlock)(file, options);
    }
    function unlockSync(file, options) {
      return toSync(lockfile2.unlock)(file, toSyncOptions(options));
    }
    function check(file, options) {
      return toPromise(lockfile2.check)(file, options);
    }
    function checkSync(file, options) {
      return toSync(lockfile2.check)(file, toSyncOptions(options));
    }
    module.exports = lock;
    module.exports.lock = lock;
    module.exports.unlock = unlock;
    module.exports.lockSync = lockSync;
    module.exports.unlockSync = unlockSync;
    module.exports.check = check;
    module.exports.checkSync = checkSync;
  }
});

// web/server-plugin.ts
import { readFileSync as readFileSync4, statSync as statSync2 } from "node:fs";
import { pathToFileURL } from "node:url";

// src/core/account-ids.ts
var ACTIVE = { anthropic: "anthropic", "openai-codex": "codex", xai: "xai", "github-copilot": "copilot" };
var activeProviderId = (provider) => ACTIVE[provider] ?? provider;
var accountProviderId = (provider, account) => {
  const id = `${activeProviderId(provider)}-${account}`;
  return id === "openai-codex" ? "openai-codex-account" : id;
};
function accountOf(id, stored) {
  const providers = Object.entries(stored);
  for (const [provider, state] of providers) if (id === provider || id === activeProviderId(provider)) return { provider, account: state?.active };
  for (const [provider, state] of providers)
    for (const account of Object.keys(state?.accounts ?? {})) if (id === accountProviderId(provider, account)) return { provider, account };
  return void 0;
}

// web/accountsList.ts
var USAGE_PROVIDERS = /* @__PURE__ */ new Set(["anthropic", "openai-codex", "xai"]);
function windowLabel(id, windowSeconds) {
  if (windowSeconds === 18e3) return "5h";
  if (windowSeconds === 604800) return "week";
  if (windowSeconds === 86400) return "day";
  const known = { five_hour: "5h", seven_day: "7d", weekly: "week", daily: "day", monthly: "month" };
  if (known[id] !== void 0) return known[id];
  const scoped = /^seven_day_(.+)$/.exec(id);
  if (scoped !== null) return `7d ${scoped[1].replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase())}`;
  return id.replace(/_/g, " ");
}

// src/model-costs.ts
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
var agentDirFrom = (env = process.env) => env["PI_CODING_AGENT_DIR"] ?? join(homedir(), ".pi", "agent");
var modelsConfigPath = (dir = agentDirFrom()) => join(dir, "models.json");
var priceOf = (value) => {
  if (typeof value !== "object" || value === null) return void 0;
  const number = (key) => {
    const held = Reflect.get(value, key);
    return typeof held === "number" && Number.isFinite(held) && held >= 0 ? held : void 0;
  };
  const input = number("input");
  const output = number("output");
  if (input === void 0 || output === void 0) return void 0;
  const cacheRead = number("cacheRead");
  const cacheWrite = number("cacheWrite");
  return { input, output, ...cacheRead === void 0 ? {} : { cacheRead }, ...cacheWrite === void 0 ? {} : { cacheWrite } };
};
function pricesFromModels(dir = agentDirFrom()) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(modelsConfigPath(dir), "utf8"));
  } catch {
    return {};
  }
  if (typeof parsed !== "object" || parsed === null) return {};
  const out = {};
  const providers = Reflect.get(parsed, "providers");
  if (typeof providers !== "object" || providers === null) return out;
  for (const provider of Object.values(providers)) {
    if (typeof provider !== "object" || provider === null) continue;
    const models = Reflect.get(provider, "models");
    for (const model of Array.isArray(models) ? models : []) {
      if (typeof model !== "object" || model === null) continue;
      const id = Reflect.get(model, "id");
      const price = priceOf(Reflect.get(model, "cost"));
      if (typeof id === "string" && price !== void 0) out[id] = price;
    }
    const overrides = Reflect.get(provider, "modelOverrides");
    if (typeof overrides !== "object" || overrides === null) continue;
    for (const [id, entry] of Object.entries(overrides)) {
      if (typeof entry !== "object" || entry === null) continue;
      const base = out[id];
      const price = priceOf({ ...base ?? {}, ...Reflect.get(entry, "cost") });
      if (price !== void 0) out[id] = price;
    }
  }
  return out;
}
function declaredCost(price, tokens) {
  if (price === void 0) return void 0;
  const perMillion = (count, usd) => usd === void 0 ? 0 : count / 1e6 * usd;
  return perMillion(tokens.input, price.input) + perMillion(tokens.cacheWrite, price.cacheWrite ?? price.input) + perMillion(tokens.output, price.output) + perMillion(tokens.cacheRead, price.cacheRead ?? price.input);
}

// web/history.ts
var HOUR = 36e5;
var HISTORY_MS = 7 * 24 * HOUR;
var num = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
var str = (value) => typeof value === "string" && value !== "" ? value : void 0;
var get = (value, key) => typeof value === "object" && value !== null ? Reflect.get(value, key) : void 0;
function activityTurn(line) {
  const provider = str(get(line, "provider"));
  if (provider === void 0) return void 0;
  const account = str(get(line, "account"));
  return {
    at: num(get(line, "at")),
    provider,
    ...account === void 0 ? {} : { account },
    model: str(get(line, "model")) ?? "unknown",
    input: num(get(line, "input")),
    output: num(get(line, "output")),
    cacheWrite: num(get(line, "cacheWrite")),
    cacheRead: num(get(line, "cacheRead")),
    cost: num(get(line, "cost"))
  };
}
function gatewayTurn(line) {
  const target = str(get(line, "target"));
  if (target === void 0 || num(get(line, "status")) >= 400) return void 0;
  const [provider = "", account = "", ...rest] = target.split("/");
  if (provider === "") return void 0;
  const spent = get(line, "estimated") === true ? 0 : 1;
  const cacheRead = num(get(line, "cacheRead"));
  return {
    at: num(get(line, "at")),
    provider,
    ...account === "" ? {} : { account },
    model: rest.join("/").replace(/:(anthropic-messages|openai-completions|openai-responses)$/, "") || "unknown",
    input: spent * Math.max(0, num(get(line, "input")) - cacheRead),
    output: spent * num(get(line, "output")),
    cacheWrite: 0,
    cacheRead: spent * cacheRead,
    cost: 0
  };
}
function keyOf({ provider, account }, { stored = {}, renames = {} }) {
  if (account === void 0) {
    const served = accountOf(provider, stored);
    if (served?.account === void 0) return served?.provider ?? provider;
    const certain = provider === accountProviderId(served.provider, served.account) || Object.keys(stored[served.provider]?.accounts ?? {}).length === 1;
    return certain ? `${served.provider}/${served.account}` : served.provider;
  }
  const now = Object.hasOwn(stored[provider]?.accounts ?? {}, account) ? account : renames[provider]?.[account] ?? account;
  return `${provider}/${now}`;
}
function buckets(turns, end, count, size) {
  const first = end - count * size;
  const out = Array.from({ length: count }, (_, index) => ({ start: first + index * size, accounts: {}, models: {}, providers: {} }));
  const add = (into, key, turn) => {
    const spend = into[key] ??= { tokens: 0, cacheRead: 0, cost: 0, turns: 0 };
    spend.tokens += turn.tokens;
    spend.cacheRead += turn.cacheRead;
    spend.cost += turn.cost;
    spend.turns += 1;
  };
  for (const turn of turns) {
    if (turn.at < first || turn.at >= end) continue;
    const bucket = out[Math.floor((turn.at - first) / size)];
    add(bucket.accounts, turn.key, turn);
    add(bucket.models, turn.model, turn);
    add(bucket.providers, turn.key.split("/")[0], turn);
  }
  return out;
}
function quotaSample(line) {
  const provider = str(get(line, "provider"));
  const account = str(get(line, "account"));
  const windows = get(line, "windows");
  if (provider === void 0 || account === void 0 || !Array.isArray(windows)) return void 0;
  return {
    at: num(get(line, "at")),
    provider,
    account,
    windows: windows.flatMap((window) => {
      const id = str(get(window, "id"));
      const used = get(window, "used");
      const seconds = get(window, "seconds");
      if (id === void 0 || typeof used !== "number") return [];
      return [{ id: windowLabel(id, typeof seconds === "number" ? seconds : void 0), left: Math.max(0, Math.min(100, Math.round(100 - used))) }];
    })
  };
}
function quotaOf(samples, now, known = {}) {
  const byHour = /* @__PURE__ */ new Map();
  for (const sample of samples) {
    if (sample.at < now - HISTORY_MS) continue;
    for (const { id, left } of sample.windows) {
      const series = `${keyOf(sample, known)}\0${id}`;
      const points = byHour.get(series) ?? /* @__PURE__ */ new Map();
      points.set(Math.floor(sample.at / HOUR), { at: sample.at, left });
      byHour.set(series, points);
    }
  }
  const quota = {};
  for (const [series, points] of byHour) {
    const [key, id] = series.split("\0");
    (quota[key] ??= {})[id] = [...points.values()].sort((a, b) => a.at - b.at);
  }
  return quota;
}
function historyOf(logs, now, known = {}) {
  const turns = logs.turns.map((turn) => ({
    at: turn.at,
    key: keyOf(turn, known),
    model: turn.model,
    tokens: turn.input + turn.output + turn.cacheWrite,
    cacheRead: turn.cacheRead,
    // A declared price re-prices the turn; what pi recorded stays as the fallback.
    cost: declaredCost(known.rates?.[turn.model], turn) ?? turn.cost,
    turns: 1
  }));
  const end = (Math.floor(now / HOUR) + 1) * HOUR;
  return { now, hours: buckets(turns, end, 24, HOUR), days: buckets(turns, end, 7, 24 * HOUR), week: buckets(turns, end, 7 * 24, HOUR), quota: quotaOf(logs.samples, now, known) };
}

// web/logTail.ts
import { open } from "node:fs/promises";
var MAX_TAIL = 8 * 1024 * 1024;
var FORGET_MS = 5 * 6e4;
var LogTail = class {
  constructor(parse) {
    this.parse = parse;
  }
  parse;
  files = /* @__PURE__ */ new Map();
  idle;
  /** What these files hold from `since` on, in the order they are named. */
  async read(paths, since) {
    const files = /* @__PURE__ */ new Map();
    for (const path of paths) {
      const handle = await open(path, "r").catch(() => void 0);
      if (handle === void 0) continue;
      try {
        const stat2 = await handle.stat({ bigint: true });
        const size = Number(stat2.size);
        const file = stat2.ino === 0n ? path : String(stat2.ino);
        const held = this.files.get(file);
        const from = held !== void 0 && held.end <= size ? held : { end: Math.max(0, size - MAX_TAIL), entries: [] };
        const buffer = Buffer.alloc(size - from.end);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, from.end);
        const whole = buffer.subarray(0, bytesRead).lastIndexOf("\n") + 1;
        const entries = [...from.entries, ...this.entriesOf(buffer.toString("utf8", 0, whole))].filter((entry) => entry.at >= since);
        files.set(file, { end: from.end + whole, entries });
      } finally {
        await handle.close();
      }
    }
    this.files = files;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.files.clear();
    }, FORGET_MS);
    this.idle.unref?.();
    return [...files.values()].flatMap(({ entries }) => entries);
  }
  entriesOf(text) {
    return text.split("\n").flatMap((line) => {
      if (line.trim() === "") return [];
      try {
        const entry = this.parse(JSON.parse(line));
        return entry === void 0 ? [] : [entry];
      } catch {
        return [];
      }
    });
  }
};

// src/core/pool-start.ts
var { starts, sentBack } = globalThis[/* @__PURE__ */ Symbol.for("pi-multi-account.pool-starts.v1")] ??= {
  starts: /* @__PURE__ */ new Map(),
  sentBack: /* @__PURE__ */ new Map()
};
function poolStart(pool, members) {
  const start = starts.get(pool);
  return start?.members === members.join() ? start.account : void 0;
}
function sendPoolBack(pool) {
  starts.delete(pool);
  sentBack.set(pool, (sentBack.get(pool) ?? 0) + 1);
}
function poolStartsStamp() {
  return [...starts].map(([pool, { account, members }]) => `${pool}:${account}:${members}`).join("|");
}

// src/core/renames.ts
import { join as join2 } from "node:path";

// src/core/storage.ts
import { createHash } from "node:crypto";
import { constants as constants2, openSync as openSync2, fstatSync as fstatSync2, readFileSync as readFileSync3, closeSync as closeSync2 } from "node:fs";

// ../pi-multi-account/node_modules/@narumitw/pi-accounts/src/storage.ts
var import_proper_lockfile = __toESM(require_proper_lockfile(), 1);
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdir,
  mkdirSync,
  openSync,
  readFileSync as readFileSync2,
  realpath,
  realpathSync,
  renameSync,
  rmdir,
  rmdirSync,
  rmSync,
  stat,
  statSync,
  utimes,
  utimesSync,
  writeFileSync
} from "node:fs";
import { dirname } from "node:path";
var PRIVATE_FILE_WRITE_OPTIONS = { encoding: "utf8", mode: 384 };
var DEFAULT_SYNC_LOCK_TIMEOUT_MS = 200;
var SYNC_LOCK_RETRY_INTERVAL_MS = 20;
var ASYNC_LOCK_RETRIES = 10;
var ASYNC_LOCK_MIN_TIMEOUT_MS = 100;
var ASYNC_LOCK_MAX_TIMEOUT_MS = 1e4;
var syncSleepState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
function createLockfileFsAdapter(source) {
  return {
    mkdir: source.mkdir,
    mkdirSync: source.mkdirSync,
    realpath: source.realpath,
    realpathSync: source.realpathSync,
    rmdir: source.rmdir,
    rmdirSync: source.rmdirSync,
    stat: source.stat,
    statSync: source.statSync,
    utimes: source.utimes,
    utimesSync: source.utimesSync
  };
}
var LOCKFILE_FS_ADAPTER = createLockfileFsAdapter({
  mkdir,
  mkdirSync,
  realpath,
  realpathSync,
  rmdir,
  rmdirSync,
  stat,
  statSync,
  utimes,
  utimesSync
});
var FileAccountStorageBackend = class {
  constructor(filePath, options = {}) {
    this.filePath = filePath;
    this.options = options;
  }
  filePath;
  options;
  read(reader) {
    if (!this.fileOrLockExistsForRead()) return reader(void 0);
    let release;
    try {
      release = this.acquireLockSyncWithRetry();
      return reader(readPrivateRegularFileIfExists(this.filePath));
    } finally {
      release?.();
    }
  }
  async readAsync(reader, signal) {
    signal?.throwIfAborted();
    if (!this.fileOrLockExistsForRead()) {
      const result = await reader(void 0);
      signal?.throwIfAborted();
      return result;
    }
    let release;
    let compromisedError;
    const throwIfCompromised = () => {
      if (compromisedError) throw compromisedError;
    };
    try {
      release = await this.acquireLockAsync((error) => {
        compromisedError = error;
      }, signal);
      throwIfCompromised();
      signal?.throwIfAborted();
      const result = await reader(readPrivateRegularFileIfExists(this.filePath));
      throwIfCompromised();
      signal?.throwIfAborted();
      return result;
    } finally {
      if (release) await release().catch(() => void 0);
    }
  }
  withLock(mutator) {
    this.ensureParentDirectory();
    let release;
    try {
      release = this.acquireLockSyncWithRetry();
      const { result, next } = mutator(readPrivateRegularFileIfExists(this.filePath));
      if (next !== void 0) this.writePrivate(next);
      return result;
    } finally {
      release?.();
    }
  }
  async withLockAsync(mutator, signal) {
    signal?.throwIfAborted();
    this.ensureParentDirectory();
    let release;
    let compromisedError;
    const throwIfCompromised = () => {
      if (compromisedError) throw compromisedError;
    };
    try {
      release = await this.acquireLockAsync((error) => {
        compromisedError = error;
      }, signal);
      throwIfCompromised();
      signal?.throwIfAborted();
      const { result, next } = await mutator(readPrivateRegularFileIfExists(this.filePath));
      throwIfCompromised();
      signal?.throwIfAborted();
      if (next !== void 0) this.writePrivate(next);
      throwIfCompromised();
      signal?.throwIfAborted();
      return result;
    } finally {
      if (release) {
        try {
          await release();
        } catch {
        }
      }
    }
  }
  fileOrLockExistsForRead() {
    if (pathEntryExists(this.filePath)) return true;
    if (pathEntryExists(`${this.filePath}.lock`)) return true;
    return pathEntryExists(this.filePath);
  }
  ensureParentDirectory() {
    const parent = dirname(this.filePath);
    mkdirSync(parent, { recursive: true, mode: 448 });
    chmodSync(parent, 448);
  }
  async acquireLockAsync(onCompromised, signal) {
    let delayMs = ASYNC_LOCK_MIN_TIMEOUT_MS;
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const release = await import_proper_lockfile.default.lock(this.filePath, {
          fs: LOCKFILE_FS_ADAPTER,
          realpath: false,
          stale: 3e4,
          onCompromised
        });
        if (!signal?.aborted) return release;
        await release().catch(() => void 0);
        signal.throwIfAborted();
      } catch (error) {
        if (!isLockHeldError(error) || attempt >= ASYNC_LOCK_RETRIES) throw error;
        const randomizedDelay = delayMs * (1 + Math.random());
        await abortableDelay(Math.min(randomizedDelay, ASYNC_LOCK_MAX_TIMEOUT_MS), signal);
        delayMs = Math.min(delayMs * 2, ASYNC_LOCK_MAX_TIMEOUT_MS);
      }
    }
  }
  acquireLockSyncWithRetry() {
    const timeoutMs = this.options.syncLockTimeoutMs ?? DEFAULT_SYNC_LOCK_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        return import_proper_lockfile.default.lockSync(this.filePath, {
          fs: LOCKFILE_FS_ADAPTER,
          realpath: false
        });
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ELOCKED") throw error;
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) throw error;
        Atomics.wait(syncSleepState, 0, 0, Math.min(SYNC_LOCK_RETRY_INTERVAL_MS, remainingMs));
      }
    }
  }
  writePrivate(contents) {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, contents, {
        ...PRIVATE_FILE_WRITE_OPTIONS,
        flag: "wx"
      });
      chmodSync(tempPath, 384);
      renameSync(tempPath, this.filePath);
      chmodSync(this.filePath, 384);
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
};
function readPrivateRegularFileIfExists(filePath) {
  return pathEntryExists(filePath) ? readPrivateRegularFile(filePath) : void 0;
}
function pathEntryExists(filePath) {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw error;
  }
}
function readPrivateRegularFile(filePath) {
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Accounts path must be a regular file: ${filePath}`);
  }
  let descriptor;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(descriptor).isFile()) {
      throw new Error(`Accounts path must be a regular file: ${filePath}`);
    }
    fchmodSync(descriptor, 384);
    return readFileSync2(descriptor, "utf8");
  } finally {
    if (descriptor !== void 0) closeSync(descriptor);
  }
}
function abortableDelay(delayMs, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, delayMs));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    const abort = () => {
      clearTimeout(timer);
      reject(
        signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted", "AbortError")
      );
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}
function isLockHeldError(error) {
  return isNodeError(error) && error.code === "ELOCKED";
}
function isNodeError(error) {
  return error instanceof Error;
}

// src/core/storage.ts
function readJson(path, missing) {
  let fd;
  try {
    fd = openSync2(path, constants2.O_RDONLY | (constants2.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error.code === "ENOENT") return missing;
    throw error;
  }
  try {
    if (!fstatSync2(fd).isFile()) throw new Error(`Not a regular file: ${path}`);
    try {
      return JSON.parse(readFileSync3(fd, "utf8"));
    } catch {
      throw new Error(`Invalid JSON file: ${path}`);
    }
  } finally {
    closeSync2(fd);
  }
}
async function updateJson(path, missing, update) {
  return new FileAccountStorageBackend(path).withLockAsync(async (raw) => {
    let current = missing;
    if (raw !== void 0) {
      try {
        current = JSON.parse(raw);
      } catch {
        throw new Error(`Invalid JSON file: ${path}`);
      }
    }
    const { value, result } = await update(current);
    return { result, next: `${JSON.stringify(value, null, 2)}
` };
  });
}
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function fingerprint(secret) {
  if (!secret) return void 0;
  return createHash("sha256").update(secret).digest("hex").slice(0, 8);
}

// src/core/renames.ts
var renamesPath = (dir) => join2(dir, "pi-multi-account-renames.json");
var empty = () => ({ version: 1, renames: {} });
function readRenames(dir) {
  try {
    const { renames } = readJson(renamesPath(dir), empty());
    return record(renames) ? renames : {};
  } catch {
    return {};
  }
}
function currentName(dir, provider, name, accounts) {
  if (Object.hasOwn(accounts, name)) return name;
  const now = readRenames(dir)[provider]?.[name];
  return now !== void 0 && Object.hasOwn(accounts, now) ? now : void 0;
}

// src/core/chains-file.ts
import { join as join3 } from "node:path";
var ALIAS_PREFIX = "anthropic-";
function chainsPathFrom(dir) {
  return process.env.PI_MULTI_ACCOUNT_CHAINS_FILE || join3(dir, "pi-multi-account-chains.json");
}
var NAME = /^[A-Za-z0-9._-]{1,64}$/;
var MODEL = /^[A-Za-z0-9._:/-]{1,200}$/;
function readChainsAt(path) {
  const file = readJson(path, { version: 1, chains: [] });
  if (file.version !== 1 || !Array.isArray(file.chains)) return [];
  return file.chains.filter((chain) => record(chain) && typeof chain.name === "string" && Array.isArray(chain.targets) && Array.isArray(chain.models));
}
async function mutateAt(path, update) {
  return updateJson(path, { version: 1, chains: [] }, async (file) => {
    const chains = Array.isArray(file.chains) ? file.chains : [];
    const { result, changed } = await update(chains);
    return { value: { version: 1, chains }, result, next: `${JSON.stringify({ version: 1, chains }, null, 2)}
`, changed };
  });
}
function checkChain(name, chains, self) {
  if (!NAME.test(name)) return 'Chain names may use letters, digits, ".", "_", "-" (max 64 chars).';
  if (name.startsWith(ALIAS_PREFIX)) return `Names starting with "${ALIAS_PREFIX}" are reserved for per-account aliases.`;
  const taken = chains.find((chain) => chain.name === name && chain.name !== self);
  return taken === void 0 ? void 0 : `"${name}" is already a chain`;
}
function chainCycle(chains, name, seen = []) {
  const chain = chains.find((candidate) => candidate.name === name);
  if (chain === void 0) return void 0;
  if (seen.includes(name)) return [...seen, name].join(" \u2192 ");
  for (const target of chain.targets) {
    if (target.chain === void 0) continue;
    const cycle = chainCycle(chains, target.chain, [...seen, name]);
    if (cycle !== void 0) return cycle;
  }
  return void 0;
}
async function saveChainAt(path, chain) {
  const clean = {
    name: chain.name,
    targets: chain.targets.map((target) => ({
      ...target.provider === void 0 ? {} : { provider: target.provider },
      ...target.chain === void 0 ? {} : { chain: target.chain },
      ...target.accounts === void 0 || target.accounts.length === 0 ? {} : { accounts: [...target.accounts] }
    })),
    models: [...new Set(chain.models.filter((model) => MODEL.test(model)))]
  };
  return mutateAt(path, async (chains) => {
    const at = chains.findIndex((candidate) => candidate.name === clean.name);
    if (at < 0) chains.push(clean);
    else chains[at] = clean;
    const cycle = chainCycle(chains, clean.name);
    if (cycle !== void 0) throw new Error(`that would make a loop: ${cycle}`);
    return { result: clean, changed: true };
  });
}
async function deleteChainAt(path, name) {
  return mutateAt(path, async (chains) => {
    const at = chains.findIndex((candidate) => candidate.name === name);
    if (at < 0) return { result: false, changed: false };
    chains.splice(at, 1);
    for (const chain of chains) chain.targets = chain.targets.filter((target) => target.chain !== name);
    return { result: true, changed: true };
  });
}

// web/server-plugin.ts
import { join as join4 } from "node:path";
var PROVIDERS = ["anthropic", "openai-codex", "xai", "github-copilot", "kimi-coding", "meta", "openai", "openrouter", "radius", "google-antigravity"];
var LABELS = {
  anthropic: "Anthropic",
  "openai-codex": "ChatGPT / Codex",
  xai: "xAI",
  "github-copilot": "GitHub Copilot",
  openai: "OpenAI",
  openrouter: "OpenRouter",
  "kimi-coding": "Kimi Coding",
  meta: "Meta",
  radius: "Radius",
  "google-antigravity": "Google Antigravity (retired)"
};
var NAME2 = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,63}$/;
var storedIn = (agentDir) => readJson(join4(agentDir, "pi-accounts.json"), {}).providers ?? {};
function piLogins(agentDir) {
  try {
    const auth = JSON.parse(readFileSync4(join4(agentDir, "auth.json"), "utf8"));
    return new Set(Object.keys(auth));
  } catch {
    return /* @__PURE__ */ new Set();
  }
}
function stringField(input, key) {
  const value = typeof input === "object" && input !== null ? Reflect.get(input, key) : void 0;
  return typeof value === "string" ? value : void 0;
}
function providerOf(input) {
  const provider = stringField(input, "provider") ?? "";
  if (!PROVIDERS.includes(provider)) throw new Error(`unknown provider "${provider}"`);
  return provider;
}
function poolOf(input) {
  const name = stringField(input, "provider") ?? "";
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error("a pool name is needed");
  return name;
}
function nameOf(input) {
  const name = stringField(input, "name") ?? "";
  if (!NAME2.test(name)) throw new Error("an account name is needed");
  return name;
}
var USAGE_TIMEOUT_MS = 75e3;
var ROUTES_FILE = "pi-multi-account-routes.json";
var REFUSALS_FILE = "pi-multi-account-refresh-failures.json";
var poolsPath = (agentDir) => process.env["PI_MULTI_ACCOUNT_POOLS_FILE"] ?? join4(agentDir, "pi-multi-account-pools.json");
function readJsonFile(path) {
  try {
    return JSON.parse(readFileSync4(path, "utf8"));
  } catch {
    return void 0;
  }
}
function triedOrder(pool, order) {
  const start = order.indexOf(poolStart(pool, order) ?? "");
  return start > 0 ? [...order.slice(start), ...order.slice(0, start)] : void 0;
}
function refusedIn(agentDir) {
  const noted = readJsonFile(join4(agentDir, REFUSALS_FILE)) ?? {};
  return (provider, name, access) => {
    const refusal = noted[`${provider}:${name}`];
    return refusal?.permanent === true && refusal.credential === fingerprint(access);
  };
}
function routingOf(agentDir, active, stored) {
  const pools = [];
  const poolsFile = readJsonFile(poolsPath(agentDir));
  const poolList = typeof poolsFile === "object" && poolsFile !== null ? Reflect.get(poolsFile, "pools") : void 0;
  if (Array.isArray(poolList))
    for (const pool of poolList) {
      const name = stringField(pool, "name");
      const accounts = typeof pool === "object" && pool !== null ? Reflect.get(pool, "accounts") : void 0;
      if (name === void 0) continue;
      const order = accounts === "all" ? active !== void 0 && stored.includes(active) ? [active, ...stored.filter((n) => n !== active)] : [...stored] : Array.isArray(accounts) ? accounts.filter((n) => typeof n === "string" && stored.includes(n)) : [];
      const tried = triedOrder(name, order);
      pools.push({ name, provider: "anthropic", order, ...tried === void 0 ? {} : { tried }, ...accounts === "all" ? { all: true } : {} });
    }
  const routesFile = readJsonFile(join4(agentDir, ROUTES_FILE));
  const routeList = typeof routesFile === "object" && routesFile !== null ? Reflect.get(routesFile, "routes") : void 0;
  const routes = Array.isArray(routeList) ? routeList.flatMap((route) => {
    const id = stringField(route, "id");
    const targets = typeof route === "object" && route !== null ? Reflect.get(route, "targets") : void 0;
    if (id === void 0 || !Array.isArray(targets)) return [];
    return [{
      id,
      mode: stringField(route, "mode") ?? "order",
      targets: targets.flatMap((target) => {
        const provider = stringField(target, "provider");
        const model = stringField(target, "model");
        const account = stringField(target, "account");
        return provider === void 0 || model === void 0 ? [] : [`${provider}${account === void 0 ? "" : `@${account}`}/${model}`];
      })
    }];
  }) : [];
  return { pools, routes };
}
function revisionOf(agentDir) {
  const stamp = (file) => {
    const stat2 = statSync2(file, { throwIfNoEntry: false });
    return stat2 === void 0 ? "none" : `${String(stat2.mtimeMs)}:${String(stat2.size)}`;
  };
  const files = [...["pi-accounts.json", "auth.json", ROUTES_FILE, REFUSALS_FILE].map((name) => join4(agentDir, name)), poolsPath(agentDir)];
  return [...files.map(stamp), poolStartsStamp()].join("|");
}
function list(agentDir) {
  const now = Date.now();
  const revision = revisionOf(agentDir);
  const signedIn = piLogins(agentDir);
  const stored = storedIn(agentDir);
  const refused = refusedIn(agentDir);
  const families = PROVIDERS.map((provider) => {
    const { active, accounts = {} } = stored[provider] ?? {};
    return {
      provider,
      label: LABELS[provider] ?? provider,
      active: active ?? null,
      // pi's own login is "no active account" in the store: it is the row that leads back from an
      // account. It says whether pi is signed in at all, so it is never a claim without a credential.
      accounts: [
        { name: "default", kind: "builtin", active: active === void 0, state: "builtin", signedIn: signedIn.has(provider) },
        ...Object.entries(accounts).map(([name, { type, key, access, expires }]) => ({
          name,
          active: name === active,
          ...type === "api_key" ? { kind: "api_key", state: "key", key: fingerprint(key) ?? "" } : { kind: "oauth", state: expires === void 0 ? "unknown" : expires > now ? "ok" : refused(provider, name, access) ? "refused" : "expired", ...expires === void 0 ? {} : { expiresAt: expires } }
        }))
      ]
    };
  });
  const anthropic = stored["anthropic"];
  return { families, routing: routingOf(agentDir, anthropic?.active, Object.keys(anthropic?.accounts ?? {})), revision, at: now };
}
function agentDirOf(env) {
  return env["PI_WEB_AGENT_DIR"] ?? agentDirFrom(env);
}
function cliPath(context) {
  return join4(context.packageRoot, "bin", "pi-multi-account.mjs");
}
function runnerFor(context) {
  return async (args, signal, timeoutMs = 2e4) => {
    const answer = await context.execFile({
      // The daemon runs Node itself; `process.execPath` is that same binary, so no PATH is assumed.
      file: process.execPath,
      args: [cliPath(context), ...args, "--agent-dir", agentDirOf(process.env)],
      signal,
      timeoutMs
    });
    if (answer.exitCode === null) throw new Error(answer.signal === null ? "the CLI ended without an exit code" : `the CLI was killed by ${answer.signal}`);
    return { stdout: answer.stdout, stderr: answer.stderr, code: answer.exitCode ?? 0 };
  };
}
function operationsFor(run, agentDir = agentDirOf({}), login = () => Promise.reject(new Error("sign-in is not available on this host")), storage = void 0) {
  const idOf = (input) => {
    const id = stringField(input, "id");
    if (id === void 0 || !/^login-\d+-\d+$/.test(id)) throw new Error("a sign-in id is needed");
    return id;
  };
  const write = (args) => async (input, { signal }) => {
    const { stdout, stderr, code } = await run(args(input), signal);
    if (code !== 0) throw new Error(stderr.trim() || "the change was refused");
    return { ok: true, message: stdout.trim() };
  };
  const turns = new LogTail(activityTurn);
  const requests = new LogTail(gatewayTurn);
  const samples = new LogTail(quotaSample);
  return {
    "accounts.list": async () => list(agentDir),
    // Cheap: the page polls this and only reads the list when it moved.
    "accounts.revision": async () => ({ at: revisionOf(agentDir) }),
    // The charts: hourly and daily spend per account, and the allowance over the last week.
    "accounts.history": async () => {
      const now = Date.now();
      const both = (file) => [join4(agentDir, `${file}.1`), join4(agentDir, file)];
      const [answered, requested, sampled] = await Promise.all([
        turns.read(both("pi-multi-account-activity.jsonl"), now - HISTORY_MS),
        requests.read([join4(agentDir, "pi-multi-account-usage.jsonl")], now - HISTORY_MS),
        samples.read(both("pi-multi-account-quota.jsonl"), now - HISTORY_MS)
      ]);
      return historyOf({ turns: [...answered, ...requested], samples: sampled }, now, { stored: storedIn(agentDir), renames: readRenames(agentDir), rates: pricesFromModels(agentDir) });
    },
    // Sign-in runs in the daemon; the page starts it, reads where it stands, answers, or cancels.
    "accounts.login.start": async (input) => {
      const mode = stringField(input, "mode");
      if (mode !== "add" && mode !== "renew") throw new Error('mode is "add" or "renew"');
      return await (await login()).startLogin({ provider: providerOf(input), name: nameOf(input), mode, agentDir });
    },
    "accounts.login.state": async (input) => (await login()).loginState(idOf(input)),
    "accounts.login.answer": async (input) => {
      const text = stringField(input, "text");
      if (text === void 0 || text.length > 8192) throw new Error("an answer is needed");
      return (await login()).answerLogin(idOf(input), text);
    },
    "accounts.login.cancel": async (input) => (await login()).cancelLogin(idOf(input)),
    // The saved chart view. Explicit saves only: a page opened elsewhere must not change the view
    // this one loads with.
    "accounts.view.read": async () => await storage?.read("view") ?? null,
    "accounts.view.save": async (input) => {
      const view = savedViewOf(input);
      await storage?.write("view", view);
      return view;
    },
    "accounts.view.reset": async () => {
      await storage?.remove("view");
      return null;
    },
    // Declared prices come from pi's own models.json, so the page only reads them.
    "accounts.rates.read": async () => pricesFromModels(agentDir),
    // The page shows every pool's order on a row of its own, so choosing an account here changes no other row.
    "accounts.activate": write((input) => ["account", "activate", providerOf(input), nameOf(input), "--keep-pools"]),
    "chains.list": async () => readChainsAt(chainsPathFrom(agentDir)),
    /** The whole chain, as the page holds it; the store validates and refuses a loop. */
    "chains.save": async (input) => {
      const raw = input ?? {};
      const name = typeof raw["name"] === "string" ? raw["name"] : "";
      const known = readChainsAt(chainsPathFrom(agentDir));
      const existing = known.find((chain2) => chain2.name === name);
      const problem = checkChain(name, known, raw["create"] === true ? void 0 : existing?.name);
      if (problem !== void 0) throw new Error(problem);
      const listed = Array.isArray(raw["targets"]) ? raw["targets"] : [];
      const models = Array.isArray(raw["models"]) ? raw["models"].filter((model) => typeof model === "string") : [];
      const chain = {
        name,
        models,
        targets: listed.flatMap((target) => {
          if (typeof target !== "object" || target === null) return [];
          const provider = Reflect.get(target, "provider");
          const chainRef = Reflect.get(target, "chain");
          const accounts = Reflect.get(target, "accounts");
          const list2 = Array.isArray(accounts) ? accounts.filter((account) => typeof account === "string") : void 0;
          if (typeof chainRef === "string") return [{ chain: chainRef }];
          if (typeof provider === "string") return [{ provider, ...list2 === void 0 || list2.length === 0 ? {} : { accounts: list2 } }];
          return [];
        })
      };
      await saveChainAt(chainsPathFrom(agentDir), chain);
      return readChainsAt(chainsPathFrom(agentDir));
    },
    "chains.delete": async (input) => {
      const name = typeof input?.name === "string" ? input.name : "";
      if (!await deleteChainAt(chainsPathFrom(agentDir), name)) throw new Error(`no chain "${name}"`);
      return readChainsAt(chainsPathFrom(agentDir));
    },
    /** A pool's order, as the page shows it. A member the page has not heard of yet keeps its place behind the others. */
    "accounts.reorder": async (input) => {
      const provider = poolOf(input);
      const asked = Array.isArray(input?.order) ? input.order.filter((name) => typeof name === "string") : [];
      const known = storedIn(agentDir)["anthropic"]?.accounts ?? {};
      const order = [...new Set(asked.map((name) => currentName(agentDir, "anthropic", name, known) ?? name))];
      const kept = await updateJson(poolsPath(agentDir), { version: 1, pools: [] }, async (data) => {
        const pools = Array.isArray(data.pools) ? data.pools : [];
        const pool = pools.find((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "name") === provider);
        const accounts = pool !== void 0 && typeof pool === "object" && pool !== null ? Reflect.get(pool, "accounts") : void 0;
        if (pool === void 0) throw new Error(`"${provider}" has no pool`);
        if (!Array.isArray(accounts)) return { value: data, result: void 0 };
        const members = accounts;
        const ordered = [.../* @__PURE__ */ new Set([...order.filter((name) => members.includes(name)), ...members])];
        Reflect.set(pool, "accounts", ordered);
        return { value: data, result: ordered };
      });
      if (!kept) throw new Error(`"${provider}" has no ordered pool`);
      sendPoolBack(provider);
      const first = kept.find((name) => Object.hasOwn(known, name));
      if (provider === "anthropic" && first !== void 0) await write(() => ["account", "activate", provider, first, "--keep-pools"])({ provider, name: first }, { signal: AbortSignal.timeout(3e4) });
      return kept;
    },
    // A pool goes on with the account that answered last, also when one before it can answer again.
    "accounts.restart": async (input) => {
      sendPoolBack(poolOf(input));
      return null;
    },
    "accounts.remove": async (input, { signal }) => {
      const provider = providerOf(input);
      const name = nameOf(input);
      const answer = await write((value) => ["account", "remove", providerOf(value), nameOf(value)])(input, { signal });
      const key = usageKey(agentDir, provider, name);
      usageCache.delete(key);
      usageRetryAfter.delete(key);
      return answer;
    },
    // Every subscription at once (no provider), one provider's, or one account's.
    "accounts.usage": async (input, { signal }) => {
      const provider = stringField(input, "provider") === void 0 ? void 0 : providerOf(input);
      if (provider !== void 0 && !USAGE_PROVIDERS.has(provider)) return [];
      const name = provider === void 0 || stringField(input, "name") === void 0 ? void 0 : nameOf(input);
      const answer = await readUsage(run, agentDir, provider, name, signal);
      if (answer === void 0) return [];
      const entries = Array.isArray(answer) ? answer : [answer];
      const failed = entries.filter((entry) => typeof entry === "object" && entry !== null && Reflect.get(entry, "error") !== void 0 && Reflect.get(entry, "windows")?.length === 0);
      if (entries.length > 0 && failed.length === entries.length) throw new Error(String(Reflect.get(failed[0], "error")));
      return answer;
    }
  };
}
var VIEWS = ["bars", "stacked", "heatmap"];
var METRICS = ["tokens", "cost"];
var SCALES = ["hours", "days", "week"];
var DIMENSIONS = ["accounts", "models", "providers"];
function savedViewOf(input) {
  const value = input ?? {};
  const pick = (field, options, fallback) => options.includes(value[field]) ? value[field] : fallback;
  return {
    view: pick("view", VIEWS, "stacked"),
    metric: pick("metric", METRICS, "tokens"),
    scale: pick("scale", SCALES, "hours"),
    dimension: pick("dimension", DIMENSIONS, "accounts")
  };
}
var USAGE_FRESH_MS = 6e4;
var USAGE_BLIND_BACKOFF_MS = 5 * 6e4;
var usageCache = /* @__PURE__ */ new Map();
var usageRetryAfter = /* @__PURE__ */ new Map();
var usageQueue = Promise.resolve();
var usageKey = (agentDir, provider, account) => `${agentDir}\0${provider}\0${account}`;
function resetUsageCacheForTesting() {
  usageCache.clear();
  usageRetryAfter.clear();
}
async function readUsage(run, agentDir, provider, name, signal) {
  const queued = (task) => {
    const next = usageQueue.then(task, task);
    usageQueue = next.catch(() => void 0);
    return next;
  };
  if (provider === void 0 || name === void 0) return await queued(() => invokeUsage(run, agentDir, provider, name, signal));
  return await queued(async () => {
    const key = usageKey(agentDir, provider, name);
    const cached = usageCache.get(key);
    const retryAt = usageRetryAfter.get(key);
    if (retryAt !== void 0 && Date.now() < retryAt) {
      const wait = `${String(Math.ceil((retryAt - Date.now()) / 1e3))}s`;
      if (cached !== void 0) {
        const previous = cached.value;
        return [{ ...cached.value, ...previous.error === void 0 ? {} : { error: `${previous.error}, retry in ${wait}` } }];
      }
      return [{ provider, account: name, windows: [], error: `HTTP 429, retry in ${wait}` }];
    }
    if (cached !== void 0 && Date.now() - cached.at < USAGE_FRESH_MS) return [cached.value];
    const answer = await invokeUsage(run, agentDir, provider, name, signal);
    if (answer === void 0) return void 0;
    const single = Array.isArray(answer) ? answer[0] : void 0;
    if (single !== void 0 && typeof single === "object" && single !== null) {
      const waitS = Number(Reflect.get(single, "retryAfterS"));
      if (Number.isFinite(waitS) && waitS > 0) usageRetryAfter.set(key, Date.now() + waitS * 1e3);
      else usageRetryAfter.delete(key);
      usageCache.set(key, { at: Date.now(), value: single });
    }
    return answer;
  });
}
async function invokeUsage(run, agentDir, provider, name, signal) {
  const { stdout, stderr, code } = await run(["usage", ...provider === void 0 ? [] : [provider], ...name === void 0 ? [] : [name], "--json"], signal, USAGE_TIMEOUT_MS);
  if (code !== 0 && /no OAuth account/.test(stderr)) return void 0;
  if (code !== 0) {
    const rate = /HTTP 429/u.test(stderr);
    return [{
      provider: provider ?? "",
      account: name ?? "",
      windows: [],
      error: stderr.trim() || "usage could not be read",
      ...rate ? { retryAfterS: USAGE_BLIND_BACKOFF_MS / 1e3 } : {}
    }];
  }
  return JSON.parse(stdout);
}
var SAMPLE_EVERY_MS = 15 * 6e4;
var sampler;
function startQuotaSampler(run, agentDir) {
  if (sampler !== void 0) clearInterval(sampler);
  sampler = setInterval(() => {
    const controller = new AbortController();
    void readUsage(run, agentDir, void 0, void 0, controller.signal).catch(() => void 0);
  }, SAMPLE_EVERY_MS);
  sampler.unref?.();
}
var plugin = {
  apiVersion: 1,
  name: "Account manager",
  activate: (context) => {
    const run = runnerFor(context);
    startQuotaSampler(run, agentDirOf(process.env));
    let loaded;
    const login = () => loaded ??= import(pathToFileURL(join4(context.packageRoot, "dist", "cli.js")).href).catch((error) => {
      loaded = void 0;
      throw error;
    });
    return { operations: operationsFor(run, agentDirOf(process.env), login, context.storage) };
  }
};
var server_plugin_default = plugin;
export {
  PROVIDERS,
  SAMPLE_EVERY_MS,
  USAGE_FRESH_MS,
  USAGE_TIMEOUT_MS,
  agentDirOf,
  server_plugin_default as default,
  operationsFor,
  resetUsageCacheForTesting,
  routingOf,
  savedViewOf
};
