import {auth} from "./firebaseConfig.js";


// Send signed-out visitors to the welcome page, unless they saw it in the last 60 minutes.
export async function redirectToWelcomeIfNecessary() {
    // 60 minutes
    // localStorage holds a string, so convert it before adding (otherwise "+" joins the digits).
    const lastWelcomed = Number(localStorage.getItem("last-welcomed") ?? -Infinity);
    if (Date.now() < lastWelcomed + 60 * 60 * 1000) {
        return
    }

    // Firebase restores a saved login asynchronously; checking currentUser before
    // this resolves would treat every signed-in user as signed out.
    await auth.authStateReady();
    if (auth.currentUser !== null) {
        return;
    }

    console.log("User is not signed in. Go to welcome page.")
    window.location.replace("/welcome")
}
