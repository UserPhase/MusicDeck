import {
  getCurrentSession,
  logout,
} from "./musicdeck";


export async function getAuthSession(signal) {
  const session = await getCurrentSession(signal);
  if (session?.authenticated === false) return null;
  if (session?.authenticated === true && session.user?.id != null) return session.user;
  throw new Error("The gateway did not return a MusicDeck session response.");
}


export function setAuthSession() {
  throw new Error("MusicDeck sessions are managed by the server");
}


export async function clearAuthSession(signal) {
  await logout(signal);
}


export async function isAuthenticated() {
  return (await getAuthSession()) !== null;
}

