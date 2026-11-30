import { jpost } from '@hooked/ext/ui';

export const markGithubNotificationsDone = (ids) => jpost('/api/github/notifications', { ids });
