// electron-builder config for the PUBLIC build (no embedded Telegram app key).
const pkg = require('../package.json');
const base = pkg.build;

module.exports = {
  ...base,
  appId: 'com.rubel.tbdrive.public',
  extraMetadata: { variant: 'public' },
  productName: 'TB Drive',
  files: [
    ...base.files,
    '!src/chave-api.dat',
  ],
  nsis: {
    ...base.nsis,
    shortcutName: 'TB Drive',
    artifactName: 'TBDrive-Public-${version}-setup.${ext}',
  },
  portable: {
    ...base.portable,
    artifactName: 'TBDrive-Public-${version}-portable.${ext}',
  },
  directories: {
    ...base.directories,
    output: 'dist-public',
  },
};
