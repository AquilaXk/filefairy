import type { AppLocale } from '@/i18n/routing';

export type AuthMailKind = 'reset' | 'verify';

export interface AuthMail {
  subject: string;
  /** Plain text only: no HTML part, no remote image, no tracked link. */
  text: string;
}

/** Minutes a password reset link works; the store keeps the token for exactly this long. */
export const RESET_TOKEN_TTL_MINUTES = 10;
/** Hours an email verification link works. */
export const VERIFY_TOKEN_TTL_HOURS = 24;

const MAIL: Record<AuthMailKind, Record<AppLocale, (link: string) => AuthMail>> = {
  reset: {
    en: (link) => ({
      subject: 'Reset your FileFairy password',
      text: [
        'Someone asked to reset the password of your FileFairy account.',
        '',
        `Open this link within ${RESET_TOKEN_TTL_MINUTES} minutes to choose a new password:`,
        link,
        '',
        'The link works once. If you did not ask for this, ignore this mail: your password stays as it is.',
        '',
      ].join('\n'),
    }),
    ko: (link) => ({
      subject: 'FileFairy 비밀번호 재설정',
      text: [
        'FileFairy 계정의 비밀번호 재설정 요청이 있었습니다.',
        '',
        `${RESET_TOKEN_TTL_MINUTES}분 안에 아래 링크를 열어 새 비밀번호를 정하세요.`,
        link,
        '',
        '링크는 한 번만 쓸 수 있습니다. 요청하지 않았다면 이 메일을 무시하세요. 비밀번호는 바뀌지 않습니다.',
        '',
      ].join('\n'),
    }),
    es: (link) => ({
      subject: 'Restablece tu contraseña de FileFairy',
      text: [
        'Alguien solicitó restablecer la contraseña de tu cuenta de FileFairy.',
        '',
        `Abre este enlace en los próximos ${RESET_TOKEN_TTL_MINUTES} minutos para elegir una contraseña nueva:`,
        link,
        '',
        'El enlace funciona una sola vez. Si no lo solicitaste, ignora este correo: tu contraseña no cambiará.',
        '',
      ].join('\n'),
    }),
    de: (link) => ({
      subject: 'FileFairy-Passwort zurücksetzen',
      text: [
        'Für dein FileFairy-Konto wurde ein Zurücksetzen des Passworts angefordert.',
        '',
        `Öffne diesen Link innerhalb von ${RESET_TOKEN_TTL_MINUTES} Minuten, um ein neues Passwort festzulegen:`,
        link,
        '',
        'Der Link ist einmalig gültig. Wenn du das nicht angefordert hast, ignoriere diese E-Mail: Dein Passwort bleibt unverändert.',
        '',
      ].join('\n'),
    }),
    fr: (link) => ({
      subject: 'Réinitialisez votre mot de passe FileFairy',
      text: [
        'Une demande de réinitialisation du mot de passe de votre compte FileFairy a été effectuée.',
        '',
        `Ouvrez ce lien dans les ${RESET_TOKEN_TTL_MINUTES} minutes pour choisir un nouveau mot de passe :`,
        link,
        '',
        'Ce lien est à usage unique. Si vous n\'êtes pas à l\'origine de cette demande, ignorez ce message : votre mot de passe reste inchangé.',
        '',
      ].join('\n'),
    }),
  },
  verify: {
    en: (link) => ({
      subject: 'Confirm your FileFairy email address',
      text: [
        'Confirm this email address for your FileFairy account.',
        '',
        `Open this link within ${VERIFY_TOKEN_TTL_HOURS} hours:`,
        link,
        '',
        'The link works once. If you did not create this account, ignore this mail.',
        '',
      ].join('\n'),
    }),
    ko: (link) => ({
      subject: 'FileFairy 이메일 주소 확인',
      text: [
        'FileFairy 계정의 이메일 주소를 확인하세요.',
        '',
        `${VERIFY_TOKEN_TTL_HOURS}시간 안에 아래 링크를 여세요.`,
        link,
        '',
        '링크는 한 번만 쓸 수 있습니다. 계정을 만들지 않았다면 이 메일을 무시하세요.',
        '',
      ].join('\n'),
    }),
    es: (link) => ({
      subject: 'Confirma tu correo electrónico en FileFairy',
      text: [
        'Confirma esta dirección de correo electrónico para tu cuenta de FileFairy.',
        '',
        `Abre este enlace en las próximas ${VERIFY_TOKEN_TTL_HOURS} horas:`,
        link,
        '',
        'El enlace funciona una sola vez. Si no creaste esta cuenta, ignora este correo.',
        '',
      ].join('\n'),
    }),
    de: (link) => ({
      subject: 'Bestätige deine E-Mail-Adresse bei FileFairy',
      text: [
        'Bestätige diese E-Mail-Adresse für dein FileFairy-Konto.',
        '',
        `Öffne diesen Link innerhalb von ${VERIFY_TOKEN_TTL_HOURS} Stunden:`,
        link,
        '',
        'Der Link ist einmalig gültig. Wenn du dieses Konto nicht erstellt hast, ignoriere diese E-Mail.',
        '',
      ].join('\n'),
    }),
    fr: (link) => ({
      subject: 'Confirmez votre adresse e-mail FileFairy',
      text: [
        'Confirmez cette adresse e-mail pour votre compte FileFairy.',
        '',
        `Ouvrez ce lien dans les ${VERIFY_TOKEN_TTL_HOURS} heures :`,
        link,
        '',
        'Ce lien est à usage unique. Si vous n\'avez pas créé ce compte, ignorez ce message.',
        '',
      ].join('\n'),
    }),
  },
};

export function renderAuthMail(kind: AuthMailKind, locale: AppLocale, link: string): AuthMail {
  return MAIL[kind][locale](link);
}
