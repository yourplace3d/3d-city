/**
 * Inside the iPhone app the page is this same build, shown by Capacitor in a native window. Its address
 * is capacitor://localhost/, and Capacitor puts its bridge on `window.Capacitor` before any script runs.
 * On the website there is no bridge, and nothing here changes anything.
 */
export const inApp = (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() === true;

/** The website's address for the place on screen: the app's own address (capacitor://localhost) opens nowhere else. */
export function webAddress(): string {
  const site = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href || 'https://yourplace3d.github.io/3d-city/';
  return site.split('#')[0] + location.hash;
}

/** Marks the page as the app's, for the few styles that differ there (`.in-app` in styles.css). */
export function markApp(): void {
  document.documentElement.classList.add('in-app');
}

/** Capacitor answers every folder address with the main page, so the about page is linked by its file. */
export function linkAboutPage(): void {
  for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href="./about/"]')) a.setAttribute('href', './about/index.html');
}
