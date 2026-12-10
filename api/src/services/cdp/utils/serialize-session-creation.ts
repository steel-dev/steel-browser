import { CdpTarget } from "puppeteer-core/internal/cdp/Target.js";

const pending = new WeakMap<CdpTarget, Promise<unknown>>();
const createCDPSession = CdpTarget.prototype.createCDPSession;

CdpTarget.prototype.createCDPSession = function (this: CdpTarget) {
  const create = () => createCDPSession.call(this);
  const previous = pending.get(this);
  const session = previous ? previous.then(create, create) : create();
  pending.set(
    this,
    session.then(
      () => undefined,
      () => undefined,
    ),
  );
  return session;
};
