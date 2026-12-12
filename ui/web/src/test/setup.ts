import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(cleanup);

// jsdom does not scroll; the site scrolls to the top of each page it opens.
window.scrollTo = () => undefined;
