export declare class Webhook {
  constructor(secret: string);
  sign(id: string, at: Date, body: string): string;
}
