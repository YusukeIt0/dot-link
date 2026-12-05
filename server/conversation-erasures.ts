import {chmodSync, existsSync} from 'node:fs';
import {DatabaseSync,type StatementSync} from 'node:sqlite';

export type ConversationKind = 'question' | 'message';

/** The bridge snapshot may be restored separately. Commit body-free identities
 * here before releasing any deleted bodies or acknowledging the owner's action. */
export class ConversationErasures {
  private readonly path:string;
  private db?:DatabaseSync;
  private lookup?:StatementSync;
  private dataVersion?:StatementSync;
  constructor(path:string) {
    this.path=path;

  }
  private open() {
    if(this.db) return this.db;
    const db=new DatabaseSync(this.path);
    try {
      chmodSync(this.path,0o600);
      db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS erased(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,PRIMARY KEY(kind,id)) WITHOUT ROWID');
      this.lookup=db.prepare('SELECT owner FROM erased WHERE kind=? AND id=?');
      this.dataVersion=db.prepare('PRAGMA data_version');
      this.db=db;
      return db;
    } catch(error) {db.close();throw error;}
  }
  version():number {
    // Before the first deletion, a poll does one filesystem probe. Afterwards,
    // SQLite reports external commits without loading the deletion history.
    if(!this.db && existsSync(this.path)) this.open();
    return Number(this.dataVersion?.get()?.data_version??0);
  }
  owner(kind:ConversationKind,id:string):string|undefined {
    return this.lookup?.get(kind,id)?.owner as string|undefined;
  }
  record(owner:string,question:string|undefined,messages:readonly string[]) {
    const db=this.open();
    db.exec('BEGIN IMMEDIATE');
    try {
      const put=db.prepare('INSERT OR IGNORE INTO erased(kind,id,owner) VALUES(?,?,?)');
      if(question) put.run('question',question,owner);
      for(const id of messages) put.run('message',id,owner);
      db.exec('COMMIT');
    } catch(error) {db.exec('ROLLBACK');throw error;}
  }
  close() {this.db?.close();this.db=undefined;this.lookup=undefined;this.dataVersion=undefined;}
}
