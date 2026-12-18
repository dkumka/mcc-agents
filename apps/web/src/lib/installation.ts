// Public build settings only. A standalone installation serves login and logout on its own origin.
export const standalone = process.env.NEXT_PUBLIC_AGENTS_STANDALONE === '1';
export const HOME = process.env.NEXT_PUBLIC_AGENTS_HOME || '/home/klemid';
export const authOrigin = standalone ? '' : 'https://mcc.klemid.ru';
