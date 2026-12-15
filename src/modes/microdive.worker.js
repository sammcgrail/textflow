// microdive.worker: builds Mandelbrot tiles for the microdive mode off the main thread.
//   in:  { t: 'job', spec, front }   queue a tile (front: ahead of everything waiting)
//        { t: 'cancel', id }         drop a tile nobody will look at
//   out: { t: 'done', id, buf, cdf, p98, inside, near, spread, bestX, bestY, ms }
// Tiles are built in ~10 ms slices so a cancel can get in between them.
import { newJob, buildSome, finish } from './microdive-core.js';

var queue = [], busy = false;
var chan = new MessageChannel();

chan.port1.onmessage = function () {
  var job = queue[0];
  if (!job) { busy = false; return; }
  if (buildSome(job, performance.now() + 10)) {
    queue.shift();
    var r = finish(job);
    r.t = 'done';
    self.postMessage(r, [r.buf.buffer, r.cdf.buffer]);
  }
  chan.port2.postMessage(0);
};

self.onmessage = function (e) {
  var m = e.data;
  if (m.t === 'job') {
    var job = newJob(m.spec);
    if (m.front) queue.unshift(job); else queue.push(job);
    if (!busy) { busy = true; chan.port2.postMessage(0); }
  } else if (m.t === 'cancel') {
    queue = queue.filter(function (j) { return j.id !== m.id; });
  }
};
