import { createContext, useContext } from 'react';
import { KIT_WORDS, type KitLanguage, type KitWords } from './language.ts';

export { KIT_WORDS, type KitLanguage, type KitWords } from './language.ts';

/** Set by KitProvider's `language`; Chinese without one. */
export const KitLanguageContext = createContext<KitLanguage>('zh');

/** The kit's own words in the language KitProvider was given. */
export function useKitWords(): KitWords {
  return KIT_WORDS[useContext(KitLanguageContext)];
}
