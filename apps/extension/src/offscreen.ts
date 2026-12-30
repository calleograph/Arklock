import { clearIfSame } from './clipboard';

chrome.runtime.onMessage.addListener((msg: { clear?: string }, _sender, reply) => {
  if (!msg.clear) return;
  void clearIfSame(msg.clear).finally(() => reply(true));
  return true;
});
