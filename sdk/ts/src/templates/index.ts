import { WelcomeTemplate } from './welcome.js';
import { NotificationTemplate } from './notification.js';
import { VerificationTemplate } from './verification.js';

export { WelcomeTemplate, NotificationTemplate, VerificationTemplate };

export const templates = {
  welcome: WelcomeTemplate,
  notification: NotificationTemplate,
  verification: VerificationTemplate,
} as const;

export type TemplateName = keyof typeof templates;
