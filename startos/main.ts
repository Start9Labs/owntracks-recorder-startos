import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { storeJson } from './fileModels/store.json'
import { i18n } from './i18n'
import { sdk } from './sdk'
import {
  mosquittoAcl,
  mosquittoAclFile,
  mosquittoConfFile,
  mosquittoConfig,
  mosquittoCreds,
  mosquittoPasswdFile,
  mqttPort,
  recorderHttpPort,
  recorderMqttUsername,
  uiPort,
} from './utils'

export const main = sdk.setupMain(async ({ effects }) => {
  console.info(i18n('Starting OwnTracks Recorder'))

  const store = await storeJson.read().const(effects)
  const users = store?.users || {}
  const recorderPassword = store?.recorderPassword || ''

  const mosquittoSub = sdk.SubContainer.of(
    effects,
    { imageId: 'mosquitto' },
    sdk.Mounts.of().mountVolume({
      volume: sdk.volumes.main,
      subpath: 'mosquitto',
      mountpoint: '/mosquitto/data',
      readonly: false,
    }),
    'mosquitto-sub',
  )
  const mosquittoRootfs = await mosquittoSub.rootfs
  await writeFile(`${mosquittoRootfs}${mosquittoConfFile}`, mosquittoConfig())
  await writeFile(`${mosquittoRootfs}${mosquittoAclFile}`, mosquittoAcl(users))

  const recorderSub = sdk.SubContainer.of(
    effects,
    { imageId: 'recorder' },
    sdk.Mounts.of().mountVolume({
      volume: sdk.volumes.main,
      subpath: 'recorder',
      mountpoint: '/store',
      readonly: false,
    }),
    'recorder-sub',
  )

  const frontendSub = sdk.SubContainer.of(
    effects,
    { imageId: 'frontend' },
    sdk.Mounts.of(),
    'frontend-sub',
  )

  return sdk.Daemons.of(effects)
    .addOneshot('setup-mosquitto', {
      subcontainer: mosquittoSub,
      exec: {
        command: [
          'sh',
          '-c',
          `rm -f ${mosquittoPasswdFile}\n` +
            `printf '%s\\n' "$CREDS" | while IFS=: read -r u p; do\n` +
            `  [ -z "$u" ] && continue\n` +
            `  if [ ! -f ${mosquittoPasswdFile} ]; then mosquitto_passwd -b -c ${mosquittoPasswdFile} "$u" "$p"; else mosquitto_passwd -b ${mosquittoPasswdFile} "$u" "$p"; fi\n` +
            `done\n` +
            `chown -R 1883:1883 /mosquitto && chmod 0600 ${mosquittoPasswdFile} ${mosquittoAclFile}`,
        ],
        user: 'root',
        env: { CREDS: mosquittoCreds(users, recorderPassword) },
      },
      requires: [],
    })
    .addDaemon('mosquitto', {
      subcontainer: mosquittoSub,
      exec: { command: sdk.useEntrypoint() },
      ready: {
        display: i18n('MQTT Broker'),
        fn: () =>
          sdk.healthCheck.checkPortListening(effects, mqttPort, {
            successMessage: i18n('The MQTT broker is ready'),
            errorMessage: i18n('The MQTT broker is not ready'),
          }),
      },
      requires: ['setup-mosquitto'],
    })
    .addOneshot('setup-recorder', {
      subcontainer: recorderSub,
      // The web map reads /store/rec and /store/last, which the recorder only creates on its first stored location
      exec: { command: ['mkdir', '-p', '/store/rec', '/store/last'] },
      requires: [],
    })
    .addDaemon('recorder', {
      subcontainer: recorderSub,
      exec: {
        command: sdk.useEntrypoint([
          '--http-host',
          '127.0.0.1',
          '--http-port',
          `${recorderHttpPort}`,
        ]),
        env: {
          OTR_HOST: '127.0.0.1',
          OTR_PORT: `${mqttPort}`,
          OTR_USER: recorderMqttUsername,
          OTR_PASS: recorderPassword,
          OTR_CLIENTID: `ot-recorder-${createHash('sha256').update(recorderPassword).digest('hex').slice(0, 16)}`,
        },
      },
      ready: {
        display: i18n('Recorder'),
        fn: () =>
          sdk.healthCheck.checkPortListening(effects, recorderHttpPort, {
            successMessage: i18n('The recorder is ready'),
            errorMessage: i18n('The recorder is not ready'),
          }),
      },
      requires: ['mosquitto', 'setup-recorder'],
    })
    .addDaemon('frontend', {
      subcontainer: frontendSub,
      exec: {
        command: sdk.useEntrypoint(),
        env: {
          LISTEN_PORT: `${uiPort}`,
          SERVER_HOST: '127.0.0.1',
          SERVER_PORT: `${recorderHttpPort}`,
        },
      },
      ready: {
        display: i18n('Admin Web Map'),
        fn: () =>
          sdk.healthCheck.checkPortListening(effects, uiPort, {
            successMessage: i18n('The admin web map is ready'),
            errorMessage: i18n('The admin web map is not ready'),
          }),
      },
      requires: ['recorder'],
    })
})
