import KasaKlapSwitch from '../src/tapo/utils/kasa-klap-switch';

const deviceId = 'A'.repeat(40);

class TestSwitch extends KasaKlapSwitch {
  readonly handshake_new = jest.fn(async () => {});

  protected readonly handleKlapRequest = jest.fn<Promise<unknown>, [string]>();

  get requests() {
    return this.handleKlapRequest;
  }
}

function sysinfo(id: string, power: number, brightness?: number) {
  return {
    system: {
      get_sysinfo: {
        err_code: 0,
        deviceId: id,
        relay_state: power,
        brightness,
      },
    },
  };
}

test('does not send a relay command to a different device at the configured IP', async () => {
  const device = new TestSwitch('192.0.2.10', deviceId, '', '');
  device.requests.mockResolvedValueOnce(sysinfo('B'.repeat(40), 0));

  await expect(device.writePower(true)).rejects.toThrow();
  expect(device.requests.mock.calls).toEqual([
    [JSON.stringify({ system: { get_sysinfo: {} } })],
  ]);
});

test('writes dimmer brightness and verifies it on the same device', async () => {
  const device = new TestSwitch('192.0.2.10', deviceId, '', '');
  device.requests
    .mockResolvedValueOnce(sysinfo(deviceId, 1, 20))
    .mockResolvedValueOnce({
      'smartlife.iot.dimmer': { set_brightness: { err_code: 0 } },
    })
    .mockResolvedValueOnce(sysinfo(deviceId, 1, 50));

  await expect(device.writeBrightness(50)).resolves.toBeUndefined();
  expect(device.requests).toHaveBeenNthCalledWith(
    2,
    JSON.stringify({
      'smartlife.iot.dimmer': { set_brightness: { brightness: 50 } },
    })
  );
  expect(device.requests).toHaveBeenCalledTimes(3);
});
