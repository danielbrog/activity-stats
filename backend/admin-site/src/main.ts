import { el } from './el';

// A stub until the sign-in page: shows that the bundled script runs under the site's CSP.
document.getElementById('app')?.replaceChildren(el('p', 'Loaded'));
