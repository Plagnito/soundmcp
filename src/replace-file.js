'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

/** Écrit à côté puis renomme : un lien déjà présent sous ce nom est remplacé, jamais suivi. */
function replaceFile(file, data) {
  const temporary = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temporary, data, { flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

module.exports = { replaceFile };
