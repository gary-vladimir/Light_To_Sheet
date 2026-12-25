// The page's scenes — start, check the keyboard, working, opening a song,
// studio — and the message on the start screen that says what went wrong.

import { $ } from "./util.js";
import { startStage } from "./stage.js";

const app = $("app");
const scenes = { idle: $("scene-idle"), align: $("scene-align"), working: $("scene-working"), opening: $("scene-opening"),
                 studio: $("scene-studio") };
const followers = [];

export const stage = startStage($("beams"), $("kb"));

/** The name of the scene that is showing. */
export const scene = () => app.dataset.scene;

/** Be told the name of the new scene whenever it changes. */
export function onScene(fn) { followers.push(fn); }

export function setScene(name) {
  const another = name !== scene();
  app.dataset.scene = name;
  for (const [key, el] of Object.entries(scenes)) el.hidden = key !== name;
  if (name === "studio" || name === "align") stage.stop(); else stage.start();
  for (const fn of followers) fn(name);
  if (name !== "idle") hideMessage();
  window.scrollTo(0, 0);
  // A screen reader goes on from where the focus is: at the scene's title. (Not at the
  // song's, which would be edited then: the studio as a whole takes the focus.)
  if (another) (scenes[name].querySelector("h1[tabindex]") || scenes[name]).focus({ preventScroll: true });
}

export function showMessage(title, body = "") {
  $("start-error-title").textContent = title;
  $("start-error-body").textContent = body;
  $("start-error-body").hidden = !body;
  $("start-error").hidden = false;
}

export function hideMessage() { $("start-error").hidden = true; }

/** An error from the API, in words that say what to do next: [title, advice]. */
export function explain(err) {
  const advice = {
    no_keyboard: "It needs to show a piano keyboard with notes falling onto it. ",
    no_notes: "Notes should fall onto the keys from above. Check that the line sits where they land.",
    not_piano: "This is built for Synthesia-style piano videos. If this is one, download it and upload the file instead.",
    download_failed: "YouTube sometimes blocks downloads. Download the video yourself, then choose the file here.",
    too_long: "",
    bad_video: "Try another copy of the video, or convert it to MP4 first.",
    rate_limited: "",
    network: "",
  };
  return [err.message || "Something went wrong.", err.detail || advice[err.type] || ""];
}
