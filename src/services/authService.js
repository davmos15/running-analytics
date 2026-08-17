import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged
} from 'firebase/auth';
import { app } from './firebaseService';

/**
 * Sign-in exists purely to gate the AI features.
 *
 * The rest of the app has never required an account and still does not — the
 * Strava/Garmin data is read without one. But the LLM callables spend real
 * money, so they check both that a caller is signed in and that their email is
 * on a server-side allowlist. Being signed in alone proves nothing; anyone can
 * create a Google account.
 */

const auth = getAuth(app);
const provider = new GoogleAuthProvider();

class AuthService {
  getCurrentUser() {
    return auth.currentUser;
  }

  /**
   * Subscribe to auth state. Also fires once immediately with the restored
   * session, so callers do not need a separate initial read.
   */
  onAuthChange(callback) {
    return onAuthStateChanged(auth, callback);
  }

  async signInWithGoogle() {
    try {
      const result = await signInWithPopup(auth, provider);
      return result.user;
    } catch (error) {
      // A closed popup is a user decision, not a failure worth shouting about.
      if (
        error.code === 'auth/popup-closed-by-user' ||
        error.code === 'auth/cancelled-popup-request'
      ) {
        return null;
      }
      if (error.code === 'auth/popup-blocked') {
        throw new Error('Your browser blocked the sign-in popup. Allow popups for this site and try again.');
      }
      if (error.code === 'auth/unauthorized-domain') {
        throw new Error(
          'This domain is not authorised for sign-in. Add it under Authentication → Settings → Authorized domains in the Firebase console.'
        );
      }
      if (error.code === 'auth/operation-not-allowed') {
        throw new Error(
          'Google sign-in is not enabled for this project. Enable it under Authentication → Sign-in method.'
        );
      }
      console.error('Sign-in failed:', error);
      throw new Error('Sign-in failed. Please try again.');
    }
  }

  async signOutUser() {
    await signOut(auth);
  }
}

const authService = new AuthService();
export default authService;
