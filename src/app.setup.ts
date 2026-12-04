import { HttpStatus, INestApplication, ValidationPipe } from '@nestjs/common';
import { ApiError } from './common/api-error';

/** HTTP pipeline configuration shared by the real server and the tests. */
export function configureApp(app: INestApplication): void {
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      exceptionFactory: (errors) =>
        new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', 'Request validation failed', {
          fields: errors.flatMap((e) => Object.values(e.constraints ?? {})),
        }),
    }),
  );
  app.enableShutdownHooks();
}
