export const TELEGRAM_USERNAME = 'LanzoPOS_Oficial';
export const TELEGRAM_CONTACT_BASE_URL = `https://t.me/${TELEGRAM_USERNAME}`;
export const TELEGRAM_SHARE_BASE_URL = 'https://t.me/share/url';
export const TELEGRAM_CHANNEL_DIRECT_MESSAGES_STATUS = 'unverified';
export const DIRECT_TELEGRAM_SUPPORT_UNVERIFIED = 'DIRECT_TELEGRAM_SUPPORT_UNVERIFIED';
export const TELEGRAM_SUPPORT_CONFIGURATION = Object.freeze({
  destination: 'public_channel_reference',
  username: TELEGRAM_USERNAME,
  directMessagesStatus: TELEGRAM_CHANNEL_DIRECT_MESSAGES_STATUS,
  statusCode: DIRECT_TELEGRAM_SUPPORT_UNVERIFIED
});

export const TELEGRAM_CONTACT_INTENT = Object.freeze({
  PRO_INQUIRY: 'pro_inquiry',
  PRO_ACTIVATION: 'pro_activation',
  PRO_RENEWAL: 'pro_renewal',
  PRO_REACTIVATION: 'pro_reactivation',
  GENERAL_SUPPORT: 'general_support',
  PRO_SUPPORT: 'pro_support',
  PRICING_INQUIRY: 'pricing_inquiry'
});

export const buildTelegramSupportTarget = () => Object.freeze({
  kind: 'channel_reference',
  status: TELEGRAM_SUPPORT_CONFIGURATION.statusCode,
  username: TELEGRAM_SUPPORT_CONFIGURATION.username,
  url: TELEGRAM_CONTACT_BASE_URL,
  preparedMessageIncluded: false
});
