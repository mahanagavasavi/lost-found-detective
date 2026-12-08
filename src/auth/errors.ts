import { FirebaseError } from '@firebase/app'

export function authErrorMessage(error: unknown) {
  switch (error instanceof FirebaseError ? error.code : '') {
    case 'auth/email-already-in-use':
      return 'An account already uses this email address. Try logging in.'
    case 'auth/invalid-email':
      return 'Enter a valid email address.'
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'The email address or password is incorrect.'
    case 'auth/weak-password':
    case 'auth/password-does-not-meet-requirements':
      return 'This password does not meet the security requirements. Try a longer password with a mix of characters.'
    case 'auth/user-disabled':
      return 'This account has been disabled.'
    case 'auth/too-many-requests':
      return 'Too many attempts. Wait a few minutes and try again.'
    case 'auth/network-request-failed':
      return 'Could not reach Firebase. Check your internet connection and try again.'
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Google sign-in was cancelled. Try again when you’re ready.'
    case 'auth/popup-blocked':
      return 'Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.'
    case 'auth/account-exists-with-different-credential':
      return 'An account already uses this email with another sign-in method. Log in with your original method.'
    case 'auth/unauthorized-domain':
      return 'Google sign-in is unavailable on this address. The domain must be authorized in Firebase.'
    case 'auth/operation-not-allowed':
    case 'auth/configuration-not-found':
    case 'auth/invalid-api-key':
      return 'This sign-in method is unavailable. Check the Firebase project settings.'
    default:
      return 'The account request could not be completed. Please try again.'
  }
}
