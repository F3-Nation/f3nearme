/** Phone sign-in is US numbers only. */
export const COUNTRY_CODE = '+1';

/** "+12085550123" → "(208) 555-0123". Anything else is returned as is. */
export function formatPhone(e164: string|null|undefined): string {
  if (!e164) {return '';}
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : e164;
}

/** Format US national digits as they are typed: (208) 555-0123. */
export function formatNational(input: string): string {
  let d = input.replace(/\D/g, '');
  // pasted or autofilled with the country code
  if (d.length === 11 && d.startsWith('1')) {d = d.slice(1);}
  d = d.slice(0, 10);
  if (d.length <= 3) {return d;}
  if (d.length <= 6) {return `(${d.slice(0, 3)}) ${d.slice(3)}`;}
  return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
}

/** The E.164 form of a typed US number, or null until it is complete. */
export function toE164(national: string): string|null {
  const digits = national.replace(/\D/g, '');
  return digits.length === 10 ? COUNTRY_CODE + digits : null;
}

const PHONE_ERRORS: Record<string, string> = {
  'auth/invalid-phone-number': 'That phone number doesn\'t look right.',
  'auth/missing-phone-number': 'Enter your phone number.',
  'auth/invalid-verification-code':
      'That code isn\'t right. Check the text and try again.',
  'auth/missing-verification-code': 'Enter the 6-digit code.',
  'auth/code-expired': 'That code expired. Send a new one.',
  'auth/too-many-requests':
      'Too many attempts. Wait a few minutes and try again.',
  'auth/quota-exceeded': 'We\'ve sent too many texts today. Try again later.',
  'auth/operation-not-allowed': 'Phone sign-in isn\'t turned on yet.',
  'auth/billing-not-enabled': 'Text messages aren\'t turned on yet.',
  'auth/captcha-check-failed':
      'The security check didn\'t go through. Try again, or use another browser.',
  'auth/invalid-app-credential':
      'The security check didn\'t go through. Try again, or use another browser.',
  'auth/network-request-failed':
      'No connection. Check your network and try again.',
};

/** A sentence someone can act on, for anything phone sign-in can throw. */
export function phoneErrorMessage(error: unknown): string {
  const code = (error as {code?: string})?.code ?? '';
  return PHONE_ERRORS[code] ?? (error as Error)?.message ??
      'Something went wrong. Try again.';
}

/** localStorage key for the number this device last signed in with. */
const REMEMBERED_PHONE_KEY = 'f3nearme.lastSignInPhone';

/** The number this device last proved, in E.164, or ''. */
export function rememberedPhone(): string {
  try {
    return localStorage.getItem(REMEMBERED_PHONE_KEY) ?? '';
  } catch (e) {
    return '';
  }
}

/** Remember a proven number here so next time it needn't be typed. */
export function rememberPhone(e164: string): void {
  try {
    localStorage.setItem(REMEMBERED_PHONE_KEY, e164);
  } catch (e) {
    // private mode: it gets typed again next time
  }
}
