/**
 * Mints a short-lived JWT for local use. Stands in for the identity provider
 * that would issue tokens in a real environment.
 *
 *   npm run token                       # read + write scopes
 *   npm run token -- capacity:read      # only the scopes listed
 */
import { config } from 'dotenv';
import { JwtService } from '@nestjs/jwt';
import { loadConfig } from '../src/config/configuration';

config();

const { jwt } = loadConfig(process.env);
const scopes = process.argv.slice(2);

const token = new JwtService().sign(
  { scope: (scopes.length ? scopes : ['capacity:read', 'capacity:write']).join(' ') },
  {
    secret: jwt.secret,
    algorithm: 'HS256',
    subject: 'local-dev',
    issuer: jwt.issuer,
    audience: jwt.audience,
    expiresIn: '1h',
  },
);
process.stdout.write(token + '\n');
