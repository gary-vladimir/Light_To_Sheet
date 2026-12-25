// Google sign-in through Firebase. Only used when the server asks for it (it
// does not in local development).

const FIREBASE_VERSION = "10.12.0";
const firebaseConfig = {
  apiKey: "AIzaSyD4oLNjDOCyjXXTm0-wL7rGTy5pyalLRXM",
  authDomain: "light-to-sheet.firebaseapp.com",
  projectId: "light-to-sheet",
  storageBucket: "light-to-sheet.firebasestorage.app",
  messagingSenderId: "2032166340",
  appId: "1:2032166340:web:b7afa51d43e57793e0f091",
  measurementId: "G-2JFB5T0109",
};

// An app on an iPhone's home screen can't sign in. The window that opens there
// has no way to tell us how it went, and Firebase would wait for it for ever. So
// the manifest asks for an app of its own only in display_override, which Safari
// doesn't know: a page on the home screen then opens in Safari. Since iOS 26 it is
// up to the person who adds it, and somebody may be here all the same.
const HOME_SCREEN = "Google's window doesn't work in an app on the home screen. Open this page in Safari instead. "
  + "To have it on the home screen, add it from there with “Open as Web App” switched off.";

const ADVICE = {
  "auth/popup-blocked": "Your browser blocked the window for it. Try again, or allow pop-ups for this page.",
  "auth/network-request-failed": "Check your connection and try again.",
};

/**
 * Firebase's modules. A module that couldn't be had once is never asked for again
 * by Safari, however good the connection is by then. So nothing is imported before
 * all of it has come; the browser keeps it, and has it at hand then.
 */
async function firebase(...names) {
  const places = names.map((name) => `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-${name}.js`);
  await Promise.all(places.map(async (place) => {
    const answer = await fetch(place);
    await answer.arrayBuffer();
    if (!answer.ok) throw new Error(`${place} answered ${answer.status}`);
  }));
  return Promise.all(places.map((place) => import(place)));
}

/**
 * Resolves to { signIn, signOut, getToken } once it is known whether somebody
 * is signed in. onChange(user | null) is called then, and whenever that changes.
 * When Firebase can't be had this fails, and may be tried again.
 */
export async function startAuth(onChange) {
  const [{ initializeApp }, lib] = await firebase("app", "auth");
  const auth = lib.getAuth(initializeApp(firebaseConfig));
  const provider = new lib.GoogleAuthProvider();
  await new Promise((known) => lib.onAuthStateChanged(auth, (user) => { onChange(user); known(); }));

  return {
    async signIn() {
      if (navigator.standalone) throw new Error(HOME_SCREEN);          // only Safari has this; it is false in an ordinary page
      try {
        await lib.signInWithPopup(auth, provider);
        return true;
      } catch (err) {
        if (err.code === "auth/popup-closed-by-user" || err.code === "auth/cancelled-popup-request") return false;
        throw Object.assign(new Error(ADVICE[err.code] || err.message), { code: err.code });
      }
    },
    signOut: () => lib.signOut(auth),
    // auth.currentUser is set the moment a sign-in completes, before the
    // change listener above has been told, so the very next request already
    // carries a token.
    async getToken() {
      try {
        return auth.currentUser ? await auth.currentUser.getIdToken() : null;
      } catch (err) {
        // It is renewed every hour, which takes a connection: that can be waited for.
        if (err.code === "auth/network-request-failed") throw new TypeError(err.message);
        throw new Error("Your sign-in has expired. Please sign out and in again.");
      }
    },
  };
}
