// Google sign-in through Firebase. Only loaded when the server asks for it
// (it does not in local development).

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

/**
 * Returns { signIn, signOut, getToken } and calls onChange(user | null)
 * whenever the signed-in user changes.
 */
export async function startAuth(onChange) {
  const base = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
  const [{ initializeApp }, lib] = await Promise.all([
    import(`${base}/firebase-app.js`),
    import(`${base}/firebase-auth.js`),
  ]);
  const auth = lib.getAuth(initializeApp(firebaseConfig));
  const provider = new lib.GoogleAuthProvider();
  let user = null;

  lib.onAuthStateChanged(auth, (next) => {
    user = next;
    onChange(next);
  });

  return {
    async signIn() {
      try {
        await lib.signInWithPopup(auth, provider);
        return true;
      } catch (err) {
        if (err.code === "auth/popup-closed-by-user" || err.code === "auth/cancelled-popup-request") return false;
        throw err;
      }
    },
    signOut: () => lib.signOut(auth),
    // auth.currentUser is set the moment a sign-in completes, before the
    // change listener above has been told, so the very next request already
    // carries a token.
    getToken: async () => {
      const current = auth.currentUser || user;
      return current ? current.getIdToken() : null;
    },
  };
}
