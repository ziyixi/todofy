import { ICONS, type IconName } from './icon-paths.ts';

export { ICONS, type IconName };

const SVG = 'http://www.w3.org/2000/svg';

/** A decorative icon: hidden from assistive technology, sized by CSS (1em unless a class says otherwise). */
export function icon(name: IconName, className = 'pc-icon'): SVGSVGElement {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', className);
  // eslint-disable-next-line no-restricted-syntax -- ICONS is this package's own constant path markup
  svg.innerHTML = ICONS[name];
  return svg;
}
