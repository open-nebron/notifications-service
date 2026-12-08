export interface SerializedNotification {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
  read: boolean;
  createdAt: string;
}

export interface PushDispatchInput {
  userId: string;
  notification: SerializedNotification;
}

export interface PushDispatcher {
  dispatch(input: PushDispatchInput): Promise<void>;
}

export class NoopPushDispatcher implements PushDispatcher {
  async dispatch(_input: PushDispatchInput): Promise<void> {
    // Wired in Stage NOTIF-2 (Web Push) and Stage NOTIF-3 (Expo Push).
  }
}

export class CompositePushDispatcher implements PushDispatcher {
  private readonly dispatchers: PushDispatcher[];

  constructor(dispatchers: PushDispatcher[]) {
    this.dispatchers = dispatchers;
  }

  async dispatch(input: PushDispatchInput): Promise<void> {
    await Promise.all(
      this.dispatchers.map((d) =>
        d.dispatch(input).catch(() => {
          // Best-effort per channel
        })
      )
    );
  }
}
