import {
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { Consumer, EachMessagePayload, Kafka, Producer, logLevel } from 'kafkajs';
import { APP_CONFIG, AppConfig } from '../config/configuration';
import { TreasuryEventProcessor } from './treasury-event.processor';
import { RejectedEventError, parseTreasuryEvent } from './treasury-events';

/**
 * Consumes the treasury topic.
 *
 * Delivery semantics: at-least-once. The offset is committed only after the
 * handler returns, and the processor is idempotent, so a crash mid-message
 * results in a harmless redelivery.
 *
 * Failure handling:
 *  - message can never succeed (RejectedEventError) -> published to the DLQ
 *    with the reason, then skipped, so one bad message cannot block a partition;
 *  - anything else (database down, DLQ publish failed) -> the error propagates,
 *    kafkajs retries with backoff and re-reads from the last committed offset.
 */
@Injectable()
export class TreasuryConsumer implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(TreasuryConsumer.name);
  private readonly kafka?: Kafka;
  private consumer?: Consumer;
  private dlqProducer?: Producer;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly processor: TreasuryEventProcessor,
  ) {
    if (config.kafka.enabled) {
      this.kafka = new Kafka({
        clientId: config.kafka.clientId,
        brokers: config.kafka.brokers,
        logLevel: logLevel.WARN,
      });
    }
  }

  async onApplicationBootstrap(): Promise<void> {
    if (!this.kafka) {
      this.logger.warn('Kafka is disabled (KAFKA_ENABLED=false); treasury events will not be consumed');
      return;
    }
    const { treasuryTopic, treasuryDlqTopic, groupId, createTopics } = this.config.kafka;

    if (createTopics) {
      const admin = this.kafka.admin();
      await admin.connect();
      try {
        const existing = new Set(await admin.listTopics());
        const missing = [treasuryTopic, treasuryDlqTopic].filter((topic) => !existing.has(topic));
        if (missing.length > 0) {
          await admin.createTopics({ topics: missing.map((topic) => ({ topic })) });
        }
      } finally {
        await admin.disconnect();
      }
    }

    this.dlqProducer = this.kafka.producer({ allowAutoTopicCreation: false });
    await this.dlqProducer.connect();

    this.consumer = this.kafka.consumer({ groupId, allowAutoTopicCreation: false });
    await this.consumer.connect();
    await this.consumer.subscribe({ topic: treasuryTopic, fromBeginning: true });
    await this.consumer.run({ eachMessage: (payload) => this.handle(payload) });
    this.logger.log(`Consuming ${treasuryTopic} as group ${groupId}`);
  }

  async onApplicationShutdown(): Promise<void> {
    // Stop fetching first so the in-flight message finishes and commits.
    await this.consumer?.disconnect();
    await this.dlqProducer?.disconnect();
  }

  private async handle({ topic, partition, message }: EachMessagePayload): Promise<void> {
    const position = `${topic}[${partition}]@${message.offset}`;
    try {
      const event = parseTreasuryEvent(message.value);
      if (!event) {
        this.logger.warn(`Ignoring message with unknown event type at ${position}`);
        return;
      }
      const outcome = await this.processor.process(event);
      this.logger.log(`${event.type} ${event.eventId} at ${position}: ${outcome}`);
    } catch (err) {
      if (!(err instanceof RejectedEventError)) throw err;

      this.logger.error(`Rejected message at ${position}: ${err.message}. Sending to DLQ`);
      await this.dlqProducer!.send({
        topic: this.config.kafka.treasuryDlqTopic,
        messages: [
          {
            key: message.key,
            value: message.value,
            headers: {
              ...message.headers,
              'x-error': err.message,
              'x-original-topic': topic,
              'x-original-partition': String(partition),
              'x-original-offset': message.offset,
            },
          },
        ],
      });
    }
  }
}
