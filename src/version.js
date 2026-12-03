// The controller's version: package.json's, which the release build sets from its tag
// (Dockerfile, ARG VERSION). "0.0.0-dev" in a development checkout.
import fs from 'node:fs';
import path from 'node:path';

export const version = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).version;
