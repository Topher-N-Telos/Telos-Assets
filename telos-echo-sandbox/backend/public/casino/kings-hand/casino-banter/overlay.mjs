import {languages} from './packs.mjs';
// Only the host's active language-Telō overlay enables teaching. Local preferences never do.
export function resolveLanguageOverlay(overlay=null,baseLanguage='en'){
 const base=Object.hasOwn(languages,baseLanguage)?baseLanguage:'en';
 const active=overlay?.active===true;
 return Object.freeze({active,language:active&&Object.hasOwn(languages,overlay.language)?overlay.language:base});
}
