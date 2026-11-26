import P100 from './p100';

type SwitchInfo = {
  deviceId?: string;
  err_code?: number;
  relay_state?: 0 | 1;
  brightness?: number;
};

type SwitchResponse = {
  system?: {
    get_sysinfo?: SwitchInfo;
    set_relay_state?: { err_code: number };
  };
  'smartlife.iot.dimmer'?: { set_brightness?: { err_code: number } };
};

// The underlying client can include session details in debug output.
const quietLog = {
  log() {},
  success() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export default class KasaKlapSwitch extends P100 {
  private pending: Promise<void> = Promise.resolve();

  private connected = false;

  constructor(
    host: string,
    private readonly expectedId: string,
    username: string,
    password: string
  ) {
    super(quietLog, host, username, password, 3);
  }

  readPower(): Promise<boolean> {
    return this.run(async () => (await this.readInfo()).relay_state === 1);
  }

  readState(): Promise<{ power: boolean; brightness: number | undefined }> {
    return this.run(async () => {
      const { relay_state: relay, brightness } = await this.readInfo();
      return {
        power: relay === 1,
        brightness:
          typeof brightness === 'number' && brightness >= 0 && brightness <= 100
            ? brightness
            : undefined,
      };
    });
  }

  writePower(state: boolean): Promise<void> {
    return this.run(async () => {
      if (((await this.readInfo()).relay_state === 1) === state) return;

      const response = await this.request({
        system: { set_relay_state: { state: state ? 1 : 0 } },
      });
      if (response.system?.set_relay_state?.err_code !== 0) {
        throw new Error('Kasa KLAP device rejected the relay command');
      }
      if (((await this.readInfo()).relay_state === 1) !== state) {
        throw new Error('Kasa KLAP device did not report the requested state');
      }
    });
  }

  readBrightness(): Promise<number> {
    return this.run(() => this.readDimmerBrightness());
  }

  writeBrightness(value: number): Promise<void> {
    if (!Number.isInteger(value) || value < 0 || value > 100) {
      return Promise.reject(new Error('Expected brightness between 0 and 100'));
    }
    const brightness = Math.max(1, value);
    return this.run(async () => {
      if ((await this.readDimmerBrightness()) === brightness) return;

      const response = await this.request({
        'smartlife.iot.dimmer': { set_brightness: { brightness } },
      });
      if (response['smartlife.iot.dimmer']?.set_brightness?.err_code !== 0) {
        throw new Error('Kasa KLAP dimmer rejected the brightness command');
      }
      if ((await this.readDimmerBrightness()) !== brightness) {
        throw new Error(
          'Kasa KLAP dimmer did not report the requested brightness'
        );
      }
    });
  }

  private async readDimmerBrightness(): Promise<number> {
    const { brightness } = await this.readInfo();
    if (typeof brightness !== 'number' || brightness < 0 || brightness > 100) {
      throw new Error('Kasa KLAP response did not include a dimmer brightness');
    }
    return brightness;
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      try {
        if (!this.connected) {
          await this.handshake_new();
          this.connected = true;
        }
        return await operation();
      } catch {
        this.connected = false;
        throw new Error('Kasa KLAP device request failed');
      }
    });
    this.pending = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }

  private async readInfo(): Promise<SwitchInfo> {
    const response = await this.request({ system: { get_sysinfo: {} } });
    const info = response.system?.get_sysinfo;
    if (
      info?.err_code !== 0 ||
      info.deviceId?.toUpperCase() !== this.expectedId ||
      (info.relay_state !== 0 && info.relay_state !== 1)
    ) {
      throw new Error('Kasa KLAP response did not match the configured device');
    }
    return info;
  }

  private request(payload: object): Promise<SwitchResponse> {
    return this.handleKlapRequest(JSON.stringify(payload));
  }
}
