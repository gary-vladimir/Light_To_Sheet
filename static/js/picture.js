// Where things are in the picture of a piano video: how large to show it, and
// which part of it when there isn't room for all. Nothing in here touches the
// page. What is known of the keyboard (document.keyboard) is measured on a frame
// of frame_width × frame_height, which may be smaller than the video itself.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The size of the picture and where it begins, so that its keys reach from x0
 * to x1: right above those of the piano roll, a note falls in the same column.
 * @param ratio  width : height of the video
 */
export function pictureOver([x0, x1], keyboard, ratio) {
  const { x_left: left = 0, x_right: right = 0, frame_width: frame = 0 } = keyboard || {};
  if (!(right > left) || !frame) return { left: x0, width: x1 - x0, height: (x1 - x0) / ratio };
  const scale = (x1 - x0) / (right - left);
  let from = x0 - left * scale, to = from + frame * scale;
  // Often the outermost keys are cut off a little by the frame. Rather than leave
  // a black sliver beside the picture, it is stretched by those few pixels.
  const sliver = (x1 - x0) * 0.015;
  if (from > x0 && from < x0 + sliver) from = x0;
  if (to < x1 && to > x1 - sliver) to = x1;
  return { left: from, width: to - from, height: (to - from) / ratio };
}

/**
 * How much of a picture is left out at its top when it is shown only so high.
 * What matters are the keys, the hands on them and the notes about to land.
 */
export function cutAt(height, shown, keyboard) {
  if (shown >= height) return (height - shown) / 2;            // room to spare: in the middle
  const { y_top: top, y_bottom: bottom, frame_height: frame } = keyboard || {};
  if (!(bottom > top) || !frame) return height - shown;
  // The engine measures the keys down to where the black ones end; the white ones are half as long again.
  const end = Math.min(1, (top + (bottom - top) * 1.9) / frame) * height;
  return clamp(end - shown, 0, height - shown);
}

/**
 * How high the video is shown.
 * @param whole   the height at which all of it is to be seen
 * @param room    what there is for the video and all that stands below it
 * @param below   what has to be left for that
 * @param share   the part of the room somebody has chosen, in percent, or null
 */
export function heightOf({ whole, room, below, share = null, usual = 42, least = 120 }) {
  const most = Math.max(least, Math.min(whole, room - below));
  return Math.round(clamp(((share ?? usual) / 100) * room, Math.min(least, whole), most));
}
