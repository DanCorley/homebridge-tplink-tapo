import { Logger } from 'homebridge';
import { L510EAccessory } from '../src/tapo/platformL510EAccessory';
import { L520EAccessory } from '../src/tapo/platformL520EAccessory';

interface PollingAccessory {
  updateState: (interval: number) => void;
  tpLinkAccessory: { getDeviceInfo: jest.Mock };
  service: { updateCharacteristic: jest.Mock };
  platform: {
    log: Logger;
    Characteristic: { On: string };
  };
}

function makeAccessory(Ctor: { prototype: object }): PollingAccessory {
  const accessory = Object.create(Ctor.prototype) as PollingAccessory;

  accessory.platform = {
    log: { debug: jest.fn() } as unknown as Logger,
    Characteristic: { On: 'On' },
  };
  accessory.service = { updateCharacteristic: jest.fn() };
  accessory.tpLinkAccessory = {
    getDeviceInfo: jest.fn().mockResolvedValue({ device_on: true }),
  };

  return accessory;
}

describe.each([
  { name: 'L510EAccessory', Ctor: L510EAccessory },
  { name: 'L520EAccessory', Ctor: L520EAccessory },
])('$name polling', ({ Ctor }) => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('keeps exactly one polling chain per accessory', async () => {
    const accessory = makeAccessory(Ctor);
    const updateState = jest.spyOn(accessory, 'updateState');

    accessory.updateState(10_000);
    await Promise.resolve();

    expect(updateState).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(10_000);
    expect(updateState).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
  });

  it('keeps one retry timer after a failed poll', async () => {
    const accessory = makeAccessory(Ctor);
    accessory.tpLinkAccessory.getDeviceInfo.mockRejectedValue(
      new Error('offline')
    );
    const updateState = jest.spyOn(accessory, 'updateState');

    accessory.updateState(10_000);
    await Promise.resolve();
    await Promise.resolve();

    expect(updateState).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(1);

    await jest.advanceTimersByTimeAsync(10_000);
    expect(updateState).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(1);
  });
});
