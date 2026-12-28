// Run via the local authenticated MongoDB shell to initialize the replica set and its users.
const admin = db.getSiblingDB('admin');
try {
  admin.runCommand({ replSetGetStatus: 1 });
} catch (error) {
  if (error.code !== 94) throw error;
  const result = admin.runCommand({
    replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] },
  });
  if (!result.ok) throw Error('Replica set initialization failed');
}
for (let remaining = 45; !admin.hello().isWritablePrimary; remaining--) {
  if (!remaining) throw Error('MongoDB primary election timed out');
  sleep(1000);
}
const application = db.getSiblingDB(process.env.MONGODB_DATABASE);
if (!application.getUser('yeti_app'))
  application.createUser({
    user: 'yeti_app',
    pwd: process.env.MONGO_APP_PASSWORD,
    roles: [{ role: 'readWrite', db: application.getName() }],
  });
if (!admin.getUser('yeti_backup'))
  admin.createUser({
    user: 'yeti_backup',
    pwd: process.env.MONGO_BACKUP_PASSWORD,
    roles: [{ role: 'backup', db: 'admin' }],
  });
