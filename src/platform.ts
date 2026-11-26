// eslint-disable-next-line import/no-extraneous-dependencies
import { APIEvent, Categories } from 'homebridge'; // enum
import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
  WithUUID,
} from 'homebridge';

import chalk from 'chalk';
import { setTimeout as delay } from 'node:timers/promises';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore
import fakegato from 'fakegato-history';
import { satisfies } from 'semver';
import { Client } from 'tplink-smarthome-api';
import type { Sysinfo } from 'tplink-smarthome-api';

import { parseConfig } from './config';
import type { TapoDeviceConfigInput, TplinkSmarthomeConfig } from './config';
import Characteristics from './characteristics';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings';
import { lookup, lookupCharacteristicNameByUUID, isObjectLike } from './utils';
import type { TplinkDevice } from './utils';
import create from './homekit-device/create';
import HomekitDevice from './homekit-device';
import TapoCharacteristics from './tapo/custom-characteristics';
import { L510EAccessory } from './tapo/platformL510EAccessory';
import { L520EAccessory } from './tapo/platformL520EAccessory';
import { L530Accessory } from './tapo/platformL530Accessory';
import { P100Accessory } from './tapo/platformP100Accessory';
import { P110Accessory } from './tapo/platformP110Accessory';
import KasaKlapSwitch from './tapo/utils/kasa-klap-switch';

// okay for reading json
// eslint-disable-next-line @typescript-eslint/no-var-requires
const packageConfig = require('../package.json');

const KASA_KLAP_POLL_INTERVAL_MS = 2_000;

export type TplinkSmarthomeAccessoryContext = {
  deviceId?: string;
  device?: TapoDeviceConfigInput;
};

export default class TplinkSmarthomePlatform implements DynamicPlatformPlugin {
  public readonly Service;

  public readonly Characteristic;

  public customCharacteristics: Record<
    string,
    WithUUID<new () => Characteristic>
  >;

  public readonly FakeGatoHistoryService;

  public config: TplinkSmarthomeConfig;

  private readonly configuredAccessories: Map<
    string,
    PlatformAccessory<TplinkSmarthomeAccessoryContext>
  > = new Map();

  private readonly homekitDevicesById: Map<string, HomekitDevice> = new Map();

  private readonly kasaKlapDeviceIds = new Set<string>();

  private readonly kasaKlapPolling = new AbortController();

  private readonly categories: Map<Categories, string> = new Map();

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API
  ) {
    this.log.info(
      '%s v%s, node %s, homebridge v%s, api v%s',
      packageConfig.name,
      packageConfig.version,
      process.version,
      api.serverVersion,
      api.version
    );
    if (!satisfies(process.version, packageConfig.engines.node)) {
      this.log.error(
        'Error: not using minimum node version %s',
        packageConfig.engines.node
      );
    }
    if (
      api.versionGreaterOrEqual == null ||
      !api.versionGreaterOrEqual('1.3.0')
    ) {
      this.log.error(
        `homebridge-tplink-tapo requires homebridge >= 1.3.0. Currently running: ${api.serverVersion}`
      );
      throw new Error(
        `homebridge-tplink-tapo requires homebridge >= 1.3.0. Currently running: ${api.serverVersion}`
      );
    }

    this.Service = this.api.hap.Service;
    this.Characteristic = this.api.hap.Characteristic;

    this.log.debug('config.json: %j', config);
    this.config = parseConfig(config);
    this.log.debug('config: %j', this.config);

    this.customCharacteristics = {
      ...Characteristics(api.hap.Characteristic),
      ...TapoCharacteristics(api.hap.Characteristic),
    };
    this.FakeGatoHistoryService = fakegato(this.api);

    this.categories.set(Categories.LIGHTBULB, 'LIGHTBULB');
    this.categories.set(Categories.OUTLET, 'OUTLET');
    this.categories.set(Categories.SWITCH, 'SWITCH');

    const tplinkApiLogger: Logging = Object.assign(() => {}, this.log, {
      prefix: `${this.log.prefix || PLATFORM_NAME}.API`,
    });

    const client = new Client({
      logger: tplinkApiLogger,
      defaultSendOptions: this.config.defaultSendOptions,
    });

    client.on('device-new', (device: TplinkDevice) => {
      this.log.info(
        `Device First Online: ${chalk.blue(`[${device.alias}]`)} %s [%s]`,
        device.deviceType,
        device.id,
        device.host,
        device.port
      );
      this.foundDevice(device);
    });

    client.on('device-online', (device: TplinkDevice) => {
      this.log.debug(
        `Device Online: ${chalk.blue(`[${device.alias}]`)} %s [%s]`,
        device.deviceType,
        device.id,
        device.host,
        device.port
      );
      this.foundDevice(device);
    });

    client.on('device-offline', (device: TplinkDevice) => {
      const deviceAccessory = this.homekitDevicesById.get(device.id);

      if (deviceAccessory !== undefined) {
        this.log.debug(
          `Device Offline: ${chalk.blue(`[${device.alias}]`)} %s [%s]`,
          deviceAccessory.homebridgeAccessory.displayName,
          device.deviceType,
          device.id,
          device.host,
          device.port
        );
      }
    });

    this.api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      this.log.debug(APIEvent.DID_FINISH_LAUNCHING);
      this.configureKasaKlapSwitches();

      client.startDiscovery({
        ...this.config.discoveryOptions,
        filterCallback: (si: Sysinfo) => {
          return si.deviceId != null && si.deviceId.length > 0;
        },
      });
      this.discoverTapoDevices();

      const refreshEmeterForAccessories = async (
        accessories: HomekitDevice[]
      ) => {
        for (const acc of accessories) {
          const device = acc.tplinkDevice;
          if (device.supportsEmeter) {
            this.log.debug(
              `getEmeterRealtime ${chalk.blue(`[${device.alias}]`)}`
            );
            // eslint-disable-next-line no-await-in-loop
            await device.emeter.getRealtime().catch((reason) => {
              this.log.error('[%s] %s', device.alias, 'emeter.getRealtime()');
              this.log.error(reason);
            });
          }
        }
      };

      const refreshEmeter = async () => {
        this.log.debug(`${chalk.magenta('refreshEmeter()')}`);
        if (this.config.emeterPollingInterval <= 0) return;

        try {
          const deviceAccessories = this.deviceAccessoriesByHost;
          const promises: Promise<unknown>[] = [];

          for (const accForHost of deviceAccessories.values()) {
            promises.push(refreshEmeterForAccessories(accForHost));
          }
          await Promise.all(promises);
        } catch (err) {
          this.log.error(`Error in ${chalk.magenta('refreshEmeter()')}:`);
          this.log.error(String(err));
        } finally {
          this.log.debug(
            `Scheduling next run of ${chalk.magenta(
              'refreshEmeter()'
            )} in %d(ms)`,
            this.config.emeterPollingInterval
          );
          setTimeout(() => {
            refreshEmeter();
          }, this.config.emeterPollingInterval);
        }
      };

      if (this.config.emeterPollingInterval > 0) refreshEmeter();
    });

    this.api.on('shutdown', () => {
      this.log.debug('shutdown');
      this.kasaKlapPolling.abort();
      client.stopDiscovery();
    });
  }

  /**
   * Return string representation of Service/Characteristic for logging
   *
   * @internal
   */
  public lsc(
    serviceOrCharacteristic: Service | Characteristic | { UUID: string },
    characteristic?: Characteristic | { UUID: string }
  ): string {
    let serviceName: string | undefined;
    let characteristicName: string | undefined;

    if (serviceOrCharacteristic instanceof this.api.hap.Service) {
      serviceName = this.getServiceName(serviceOrCharacteristic);
    } else if (
      serviceOrCharacteristic instanceof this.api.hap.Characteristic ||
      ('UUID' in serviceOrCharacteristic &&
        typeof serviceOrCharacteristic.UUID === 'string')
    ) {
      characteristicName = this.getCharacteristicName(serviceOrCharacteristic);
    }

    if (characteristic instanceof this.api.hap.Characteristic) {
      characteristicName = this.getCharacteristicName(characteristic);
    }

    if (serviceName != null && characteristicName != null) {
      return `[${chalk.yellow(serviceName)}.${chalk.green(
        characteristicName
      )}]`;
    }
    if (serviceName !== undefined) return `[${chalk.yellow(serviceName)}]`;
    return `[${chalk.green(characteristicName)}]`;
  }

  private get deviceAccessoriesByHost(): Map<string, HomekitDevice[]> {
    const byHost: Map<string, HomekitDevice[]> = new Map();
    for (const [, tpLinkAccessory] of this.homekitDevicesById) {
      const { host } = tpLinkAccessory.tplinkDevice;
      const arr = byHost.get(host);
      if (arr != null) {
        arr.push(tpLinkAccessory);
      } else {
        byHost.set(host, [tpLinkAccessory]);
      }
    }
    return byHost;
  }

  private createHomekitDevice(
    accessory: PlatformAccessory<TplinkSmarthomeAccessoryContext> | undefined,
    tplinkDevice: TplinkDevice
  ): HomekitDevice {
    return create(this, this.config, accessory, tplinkDevice);
  }

  getCategoryName(category: Categories): string | undefined {
    return this.categories.get(category);
  }

  getServiceName(service: { UUID: string }): string | undefined {
    return lookup(
      this.api.hap.Service,
      (thisKeyValue, value) =>
        isObjectLike(thisKeyValue) &&
        'UUID' in thisKeyValue &&
        thisKeyValue.UUID === value,
      service.UUID
    );
  }

  getCharacteristicName(
    characteristic: WithUUID<{ name?: string; displayName?: string }>
  ): string | undefined {
    if ('name' in characteristic && characteristic.name !== undefined)
      return characteristic.name;
    if (
      'displayName' in characteristic &&
      characteristic.displayName !== undefined
    )
      return characteristic.displayName;

    if ('UUID' in characteristic) {
      return lookupCharacteristicNameByUUID(
        this.api.hap.Characteristic,
        characteristic.UUID
      );
    }
    return undefined;
  }

  /**
   * Registers a Homebridge PlatformAccessory.
   *
   * Calls {@link external:homebridge.API#registerPlatformAccessories}
   */
  registerPlatformAccessory(
    platformAccessory: PlatformAccessory<TplinkSmarthomeAccessoryContext>
  ): void {
    this.log.debug(
      `registerPlatformAccessory(${chalk.blue(
        `[${platformAccessory.displayName}]`
      )})`
    );
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
      platformAccessory,
    ]);
  }

  /**
   * Function invoked when homebridge tries to restore cached accessory
   */
  configureAccessory(
    accessory: PlatformAccessory<TplinkSmarthomeAccessoryContext>
  ): void {
    this.log.info(
      `Configuring cached accessory: ${chalk.blue(
        `[${accessory.displayName}]`
      )} UUID: ${accessory.UUID} deviceId: %s `,
      accessory.context?.deviceId
    );
    this.log.debug('%O', accessory.context);

    this.configuredAccessories.set(accessory.UUID, accessory);
  }

  /**
   * Adds a new or existing real device.
   */
  private foundDevice(device: TplinkDevice): void {
    const deviceId = device.id;

    if (deviceId == null || deviceId.length === 0) {
      this.log.error('Missing deviceId: %s', device.host);
      return;
    }

    if (
      this.kasaKlapDeviceIds.has(deviceId.toUpperCase()) ||
      this.homekitDevicesById.get(deviceId) !== undefined
    ) {
      return;
    }

    this.log.info(
      `Adding: ${chalk.blue(`[${device.alias}]`)} %s [%s]`,
      device.deviceType,
      deviceId
    );

    const uuid = this.api.hap.uuid.generate(deviceId);
    const accessory = this.configuredAccessories.get(uuid);

    this.homekitDevicesById.set(
      device.id,
      this.createHomekitDevice(accessory, device)
    );
  }

  private configureKasaKlapSwitches(): void {
    const { kasaKlapSwitches, username, password } = this.config;
    if (kasaKlapSwitches.length === 0) return;
    if (!username || !password) {
      this.log.warn('Kasa KLAP devices require TP-Link account credentials');
      return;
    }

    const { Switch, Outlet, Lightbulb } = this.Service;
    const { On, OutletInUse, Brightness } = this.Characteristic;
    kasaKlapSwitches.forEach(({ host, deviceId }) => {
      const expectedId = deviceId.toUpperCase();
      if (this.kasaKlapDeviceIds.has(expectedId)) return;
      const accessory = [...this.configuredAccessories.values()].find(
        (entry) => entry.context.deviceId?.toUpperCase() === expectedId
      );
      const outlet = accessory?.getService(Outlet);
      const dimmer = accessory?.getService(Lightbulb);
      const service = accessory?.getService(Switch) ?? outlet ?? dimmer;
      if (!accessory || !service) {
        this.log.warn(
          'No compatible cached accessory for Kasa KLAP host %s',
          host
        );
        return;
      }

      const device = new KasaKlapSwitch(host, expectedId, username, password);
      const on = service.getCharacteristic(On);
      const outletInUse = outlet?.getCharacteristic(OutletInUse);
      const brightness = dimmer?.testCharacteristic(Brightness)
        ? dimmer.getCharacteristic(Brightness)
        : undefined;
      let writeRevision = 0;

      on.onGet(() => device.readPower()).onSet(async (value) => {
        if (typeof value !== 'boolean')
          throw new Error('Expected switch state');
        writeRevision += 1;
        const startedAt = performance.now();
        await device.writePower(value);
        this.log.info(
          '[%s] KLAP power confirmed: %s (%d ms)',
          accessory.displayName,
          value,
          Math.round(performance.now() - startedAt)
        );
      });
      outletInUse?.onGet(() => device.readPower());
      brightness
        ?.onGet(() => device.readBrightness())
        .onSet(async (value) => {
          if (typeof value !== 'number') throw new Error('Expected brightness');
          writeRevision += 1;
          await device.writeBrightness(value);
        });

      const { signal } = this.kasaKlapPolling;
      const poll = async (): Promise<void> => {
        const revision = writeRevision;
        try {
          const state = await device.readState();
          if (signal.aborted || revision !== writeRevision) return;
          if (on.value !== state.power) {
            on.updateValue(state.power);
            this.log.info(
              '[%s] KLAP state changed: %s',
              accessory.displayName,
              state.power
            );
          }
          if (outletInUse && outletInUse.value !== state.power) {
            outletInUse.updateValue(state.power);
          }
          if (
            brightness &&
            state.brightness !== undefined &&
            brightness.value !== state.brightness
          ) {
            brightness.updateValue(state.brightness);
          }
        } catch (error) {
          this.log.debug(
            '[%s] KLAP status read failed: %s',
            accessory.displayName,
            error
          );
        } finally {
          if (!signal.aborted) {
            delay(KASA_KLAP_POLL_INTERVAL_MS, undefined, {
              signal,
              ref: false,
            }).then(poll, () => undefined);
          }
        }
      };
      this.kasaKlapDeviceIds.add(expectedId);
      this.log.info(
        '[%s] Using Kasa KLAP v2 at %s',
        accessory.displayName,
        host
      );
      poll();
    });
  }

  private discoverTapoDevices(): void {
    if (this.config.tapo.devices.length === 0) return;

    if (this.config.username === '' || this.config.password === '') {
      this.log.warn(
        'Skipping configured Tapo devices because username/password are not set'
      );
      return;
    }

    for (const device of this.config.tapo.devices) {
      this.registerTapoDevice(device);
    }
  }

  private registerTapoDevice(device: TapoDeviceConfigInput): void {
    const uuid = this.api.hap.uuid.generate(
      device.host + (device.name != null ? device.name : '')
    );
    const displayName = device.name ?? device.host;
    const existingAccessory = this.configuredAccessories.get(uuid);
    const category = TplinkSmarthomePlatform.isTapoLight(device)
      ? Categories.LIGHTBULB
      : Categories.OUTLET;
    const PlatformAccessoryCtor = this.api.platformAccessory;
    const accessory =
      existingAccessory ??
      new PlatformAccessoryCtor(displayName, uuid, category);

    accessory.context.device = {
      ...device,
      name: displayName,
    };

    this.createTapoAccessory(accessory, device);

    if (existingAccessory != null) {
      this.log.info(
        `Restoring configured Tapo accessory: ${chalk.blue(`[${displayName}]`)}`
      );
      this.api.updatePlatformAccessories([existingAccessory]);
      return;
    }

    this.log.info(
      `Adding configured Tapo accessory: ${chalk.blue(`[${displayName}]`)}`
    );
    this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
      accessory,
    ]);
  }

  private createTapoAccessory(
    accessory: PlatformAccessory,
    device: TapoDeviceConfigInput
  ): unknown {
    const timeout = device.timeout ?? 2;
    const type = device.type?.toLowerCase() ?? 'plug';

    if (type === 'colorlight' || type === 'l530' || type === 'l530e') {
      return new L530Accessory(
        this.log,
        this,
        accessory,
        timeout,
        device.updateInterval
      );
    }
    if (type === 'whitelight' || type === 'l520' || type === 'l520e') {
      return new L520EAccessory(
        this.log,
        this,
        accessory,
        timeout,
        device.updateInterval
      );
    }
    if (type === 'light' || type === 'l510' || type === 'l510e') {
      return new L510EAccessory(
        this.log,
        this,
        accessory,
        timeout,
        device.updateInterval
      );
    }
    if (type === 'powerplug' || type === 'p110') {
      return new P110Accessory(
        this.log,
        this,
        accessory,
        timeout,
        device.updateInterval
      );
    }
    return new P100Accessory(
      this.log,
      this,
      accessory,
      timeout,
      device.updateInterval
    );
  }

  private static isTapoLight(device: TapoDeviceConfigInput): boolean {
    const type = device.type?.toLowerCase();
    return (
      type === 'colorlight' ||
      type === 'whitelight' ||
      type === 'light' ||
      type === 'l510' ||
      type === 'l510e' ||
      type === 'l520' ||
      type === 'l520e' ||
      type === 'l530' ||
      type === 'l530e'
    );
  }
}
