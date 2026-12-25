// The engraver: OpenSheetMusicDisplay, which makes a drawing out of MusicXML.
// It is large, so it is fetched when there is a score to show, and not before.

import { mend, settle } from "./housestyle.js";

const OSMD_URL = "https://cdn.jsdelivr.net/npm/opensheetmusicdisplay@1.9.0/build/opensheetmusicdisplay.min.js";
let loading = null;

/** Fetch it, once. When it can't be had this fails, and the next call tries again. */
export function loadEngraver() {
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = OSMD_URL;
      script.onload = () => { mend(window.opensheetmusicdisplay); hasten(window.opensheetmusicdisplay); resolve(); };
      script.onerror = () => { loading = null; reject(new Error("notation renderer unavailable")); };
      document.head.appendChild(script);
    });
  }
  return loading;
}

/** Whether it has arrived. */
export const engraverThere = () => Boolean(window.opensheetmusicdisplay);

/** An engraver that draws into host. title says whether the title goes above the first bar. */
export function newEngraver(host, { title }) {
  const osmd = new window.opensheetmusicdisplay.OpenSheetMusicDisplay(host, {
    backend: "svg",
    autoResize: false,
    autoBeam: false,
    drawTitle: title,
    drawSubtitle: false,
    drawComposer: false,
    drawLyricist: false,
    drawPartNames: false,
    drawMeasureNumbers: true,
    drawingParameters: "compacttight",
    pageFormat: "Endless",
  });
  settle(osmd);
  return osmd;
}

// Whenever it has drawn a bar, it puts the places of the notes right: not only
// of this bar, but of the whole song, bar after bar. For a long song that is
// half of the time it takes. The notes of the bar are enough, the others have
// their turn with their own.
function hasten({ VexFlowMeasure }) {
  const { correctNotePositions } = VexFlowMeasure.prototype;
  VexFlowMeasure.prototype.correctNotePositions = function () {
    const own = this.staffEntries.flatMap((entry) => entry.graphicalVoiceEntries.map((voice) => voice.parentVoiceEntry));
    correctNotePositions.call(Object.create(this, { getVoicesWithinMeasure: { value: () => [{ VoiceEntries: own }] } }));
  };
}
