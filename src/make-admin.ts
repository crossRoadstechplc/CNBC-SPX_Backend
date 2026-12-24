import pg from 'pg';

import { connectionConfig } from './db.ts';

const args = process.argv.slice(2);
const email = args.find((a) => !a.startsWith('--'))?.toLowerCase();
const url = process.env.DATABASE_URL;
if (!email || !url) {
  console.error('Usage: npm run make-admin -- <email>   (DATABASE_URL must be set)');
  process.exit(1);
}

const client = new pg.Client(connectionConfig(url));
await client.connect();
try {
  const { rows: [user] } = await client.query(
    `select u.id, u."emailVerified" as verified, u."createdAt"::text as created, p.display_name as name, p.is_admin,
       array(select a."providerId" from account a where a."userId" = u.id) as methods
     from "user" u join profiles p on p.id = u.id where u.email = $1`, [email]);
  if (!user) {
    console.error('No account with that email. Create it in the app first, then run this again.');
    process.exitCode = 1;
  } else {
    console.log(`Account "${user.name}", created ${user.created}, signs in with: ${user.methods.join(', ')}.`);
    if (user.is_admin) {
      console.log('It is already an admin.');
    } else if (!user.verified && !args.includes('--unverified')) {
      // Anyone can register any address with a password, so the address alone does not prove whose account this is.
      console.error('Nobody has proved that they own this email address. If you are sure this account is yours, '
        + 'run the command again with --unverified at the end. Accounts made with Google do not need this.');
      process.exitCode = 1;
    } else {
      await client.query(
        `with made as (update profiles set is_admin = true where id = $1 returning id)
         insert into member_changes (member_id, action) select id, 'make_admin' from made`, [user.id]);
      console.log('It is now an admin.');
    }
  }
} finally {
  await client.end();
}
