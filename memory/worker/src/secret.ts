/**
 * Whether a text holds a credential, which this store refuses (../../docs/design.md "What it holds"): it is read by every
 * assistant and copied into backups, so a password has no place in it. By shape only, and strict: a refusal costs one
 * more sentence, a stored key costs more.
 */

const SHAPES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY/,
  // Keys and tokens that name their kind.
  /\b(sk|pk|rk)[-_](live|test|ant|proj|or)[-_\w]{8,}/i,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[opsur]_[A-Za-z0-9]{12,}|\bgithub_pat_\w{12,}|\bglpat-[\w-]{12,}/,
  /\bxox[abeoprs]-[\w-]{8,}/,
  /\bAKIA[A-Z0-9]{12,}|\bAIza[\w-]{20,}|\bntn_\w{16,}|\bsecret_\w{16,}/,
  /\beyJ[\w-]{8,}\.[\w-]{8,}/,
  // A word for a credential, and right after it something that is one.
  /(密码|口令|密钥|验证码|password|passwd|passcode|passphrase|secret key|api[ -]?key|access token)["'”」]?\s*(是|为|is|[:：=])\s*["'“「]?[!-~]{4,}/i,
  /\b\d{3}-\d{2}-\d{4}\b/,
];

/** A long run of letters of both cases and digits: a token whose kind nobody wrote down. */
function randomLooking(text: string): boolean {
  return (text.match(/[A-Za-z0-9_-]{28,}/g) ?? []).some(
    (run) => /[a-z]/.test(run) && /[A-Z]/.test(run) && (run.match(/\d/g) ?? []).length >= 3,
  );
}

/** Luhn's check, which every payment card number passes and one in ten others. */
function cardNumber(digits: string): boolean {
  const sum = Array.from(digits)
    .reverse()
    .reduce((total, digit, index) => {
      const value = Number(digit) * (index % 2 === 1 ? 2 : 1);
      return total + (value > 9 ? value - 9 : value);
    }, 0);
  return sum % 10 === 0;
}

function holdsCard(text: string): boolean {
  return (text.match(/(?<![\d.])\d(?:[ -]?\d){12,18}(?![\d.])/g) ?? []).some((run) =>
    cardNumber(run.replace(/\D/g, '')),
  );
}

export function looksSecret(text: string): boolean {
  return SHAPES.some((shape) => shape.test(text)) || randomLooking(text) || holdsCard(text);
}
