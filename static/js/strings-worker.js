// Works out the strings of the piano (strings.js) while the page goes on: gets
// the numbers of the samples wanted, most urgent first, and sends each when it is done.

import { SAMPLES, strike } from "./strings.js";

self.onmessage = ({ data }) => {
  for (const index of data) {
    const work = strike(SAMPLES[index]);
    let step;
    do step = work.next(); while (!step.done);
    self.postMessage({ index, samples: step.value }, [step.value.buffer]);
  }
};
