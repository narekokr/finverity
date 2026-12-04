import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_CONFIG, loadConfig } from './configuration';

@Global()
@Module({
  // ConfigModule is used only to load `.env` into process.env for local runs.
  imports: [ConfigModule.forRoot({ ignoreEnvFile: process.env.NODE_ENV === 'production' })],
  providers: [{ provide: APP_CONFIG, useFactory: () => loadConfig(process.env) }],
  exports: [APP_CONFIG],
})
export class AppConfigModule {}
