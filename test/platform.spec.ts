import { EventEmitter, once } from 'events';
import { APIEvent } from 'homebridge';
import { HomebridgeAPI } from 'homebridge/lib/api';
import { Client } from 'tplink-smarthome-api';
// const rewire = require('rewire');

import TplinkTapoPlatform from '../src/platform';
import KasaKlapSwitch from '../src/tapo/utils/kasa-klap-switch';

// const { TplinkAccessory } = require('../lib/tplink-accessory');

import {
  platformAccessories,
  platformAccessoriesIssues,
} from './fixtures/platform-accessories';

const log = () => {};
log.prefix = '';
log.debug = () => {};
log.error = () => {};
log.info = () => {};
log.success = () => {};
log.log = () => {};
log.warn = () => {};

describe('TplinkTapoPlatform', function () {
  let platform: TplinkTapoPlatform;
  let tplinkDevice: EventEmitter;
  beforeEach(function () {
    platform = new TplinkTapoPlatform(
      log,
      { platform: '', name: 'tplink' },
      new HomebridgeAPI()
    );

    tplinkDevice = new EventEmitter();
    Object.assign(tplinkDevice, {
      id: 'ABC',
      deviceType: 'plug',
      model: 'HS100',
      supportsDimmer: false,
      alias: 'TEST',
    });
  });

  // describe('~createTplinkAccessory', function () {
  //   const createTplinkAccessory = TplinkTapoPlatform.__get__(
  //     'createTplinkAccessory'
  //   );
  //   // const platform = { config: { switchModels: ['HS200'] } };
  //   it('should create TplinkAccessory', function () {
  //     const accessory = createTplinkAccessory(platform, null, tplinkDevice);
  //     expect(accessory).to.be.instanceof(TplinkAccessory);
  //   });
  // });

  describe('#addAccessory', function () {
    it.skip('should add platformAccessory to #homebridgeAccessories', function () {});
  });

  describe('#configureAccessory', function () {
    platformAccessories.forEach(function (platformAccessory) {
      describe(platformAccessory.displayName, function () {
        it('should add platformAccessory to #configuredAccessories', function () {
          platform.configureAccessory(platformAccessory);

          // eslint-disable-next-line @typescript-eslint/dot-notation
          const hbAccessories = platform['configuredAccessories'];

          expect(hbAccessories).toBeInstanceOf(Map);
          expect(hbAccessories).toHaveProperty('size', 1);
          expect(hbAccessories.get(platformAccessory.UUID)).toBe(
            platformAccessory
          );
        });
      });
    });

    describe('Context Missing', function () {
      it('should add platformAccessory to #configuredAccessories', function () {
        const platformAccessory =
          platformAccessoriesIssues.get('CONTEXT_MISSING');
        platform.configureAccessory(platformAccessory);

        // eslint-disable-next-line @typescript-eslint/dot-notation
        const hbAccessories = platform['configuredAccessories'];

        expect(hbAccessories).toBeInstanceOf(Map);
        expect(hbAccessories).toHaveProperty('size', 1);
        expect(hbAccessories.get(platformAccessory.UUID)).toBe(
          platformAccessory
        );
      });
    });
  });

  it('publishes external KLAP changes through the existing HomeKit characteristic', async () => {
    const api = new HomebridgeAPI();
    const deviceId = 'A'.repeat(40);
    const startDiscovery = jest
      .spyOn(Client.prototype, 'startDiscovery')
      .mockImplementation();
    const readState = jest
      .spyOn(KasaKlapSwitch.prototype, 'readState')
      .mockResolvedValueOnce({ power: false, brightness: undefined })
      .mockResolvedValue({ power: true, brightness: undefined });
    const instance = new TplinkTapoPlatform(
      log,
      {
        platform: 'TplinkTapo',
        username: 'example',
        password: 'example',
        emeterPollingInterval: 0,
        kasaKlapSwitches: [{ host: '192.0.2.10', deviceId }],
      },
      api
    );
    const { platformAccessory: PlatformAccessory } = api;
    const accessory = new PlatformAccessory(
      'Test Switch',
      api.hap.uuid.generate(deviceId)
    );
    accessory.context.deviceId = deviceId;
    const on = accessory
      .addService(api.hap.Service.Switch)
      .getCharacteristic(api.hap.Characteristic.On);
    on.updateValue(false);
    instance.configureAccessory(accessory);

    try {
      const change = once(on, 'change');
      api.emit(APIEvent.DID_FINISH_LAUNCHING);
      await expect(change).resolves.toEqual([
        expect.objectContaining({ oldValue: false, newValue: true }),
      ]);
      expect(readState).toHaveBeenCalledTimes(2);
    } finally {
      api.emit(APIEvent.SHUTDOWN);
      startDiscovery.mockRestore();
      readState.mockRestore();
    }
  });
});
