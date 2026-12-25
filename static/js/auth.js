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

const ADVICE = {
  "auth/popup-blocked": "Your browser blocked the window for it. Allow pop-ups for this page, then try again.",
  "auth/network-request-failed": "Check your connection and try again.",
};

/**
 * Resolves to { signIn, signOut, getToken } once it is known whether somebody
 * is signed in. onChange(user | null) is called then, and whenever that changes.
 */
export async function startAuth(onChange) {
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [{ initializeApp }, lib] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
  ]);
  const auth = lib.getAuth(initializeApp(firebaseConfig));
  const provider = new lib.GoogleAuthProvider();
  await new Promise((known) => lib.onAuthStateChanged(auth, (user) => { onChange(user); known(); }));

  return {
    async signIn() {
      try {
        await lib.signInWithPopup(auth, provider);
        return true;
      } catch (err) {
        if (err.code === "auth/popup-closed-by-user" || err.code === "auth/cancelled-popup-request") return false;
        throw new Error(ADVICE[err.code] || err.message);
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
