# Licenca

A hospital receives a genuine licence. A week later, the chamber revokes it.
What happens when the hospital checks the original file again?

Licenca verifies the file against its original fingerprint and checks the latest
decision before showing whether the licence is valid today.

## 1. Start the demo

### What you need

| Requirement | Detail |
|---|---|
| Docker | Docker Desktop (macOS, Windows with Linux containers) or Docker Engine with the Compose plugin (Linux), running |
| Node.js | 22.12 or later, with npm. It only starts the commands. The app itself runs in Docker |
| Internet | For the first run, which downloads about 6 GB of container images |
| Free ports | 23000, 28080, 28081, 28545, 25100 and 25432 on this machine |
| Time | About 5 to 20 minutes for the first run, depending on the connection. Later starts take seconds |
| Authenticator app | Only for section 3: Google Authenticator, Microsoft Authenticator or any other app for 6-digit codes, on a phone |

**Tested on macOS (Apple Silicon) and Linux**, each from a fresh clone of this repository.
It has not been run on Windows. There, use Docker Desktop and run the same commands in
PowerShell or Git Bash.

### Run it

In the folder containing this README, run one command in one terminal.

```sh
npm run demo
```

Wait for the licence table and open **[localhost:23000](http://localhost:23000)**.
No sign-in or staff setup is needed for any public check in section 2.

**Staff accounts are not created by this command.** The chamber office (registrars,
officers and administrators) is needed only for section 3. To create those accounts,
run the command in section 3.1, `npm run stack:staff-init`, once the demo is up.

The first run downloads container images and builds the app. Docker installs the app
dependencies. The command creates local settings, waits for healthy services and
registers 14 fictional licences and nine events through the app, one write at a time.
The first licence from each chamber also creates its schema and profile.

This is a local proof of concept for BlockJump Challenge 1. Neither chamber operates
the demo. All names and records are fictional.

## 2. Check a licence

Enter a number or open its link. These are the expected results for December 2026.

| Licence | Holder | Expected result |
|---|---|---|
| [OIK-100001](http://localhost:23000/n/OIK-100001) | Blerta Krasniqi | Valid |
| [OIK-100005](http://localhost:23000/n/OIK-100005) | Shpresa Morina | Suspended |
| [OIK-100007](http://localhost:23000/n/OIK-100007) | Driton Gërvalla | Revoked |
| [OMK-100001](http://localhost:23000/n/OMK-100001) | Agron Bytyqi | Valid |
| [OMK-100005](http://localhost:23000/n/OMK-100005) | Ilir Shala | Revoked |

The dates are fixed. A valid licence can expire in a later demonstration.

### 2.1 Inspect a revocation

1. Open **OIK-100007**. The current decision is **Licence revoked**.
2. Scroll to **History of this licence**. Version 1 records issue. Version 2 records revocation.
3. Open **Show the evidence** to compare the fingerprint computed by the browser
   with the value stored in the contract.

The first version remains authentic. The latest version determines the status.

### 2.2 Try an altered file

1. Open **OIK-100001** and choose **Download licence file**.
2. Keep the original. In a copy of the JSON file, change the holder’s name and save.
3. Return to the [register](http://localhost:23000) and choose **Check a licence file instead**.
4. Check the copy. Expect **Altered document**. Check the original. Expect **Valid licence**.

For a quick comparison without editing a file, open **Show the evidence** on the
result page and find **Try changing the record**. The experiment changes a local copy only.

## 3. Issue and revoke a licence

This optional walkthrough uses two registrar accounts. Public verification remains
available while you work. Have an authenticator app ready.

### 3.1 Prepare the office

```sh
npm run stack:staff-init
```

This creates seven demo accounts for each chamber on your machine: three administrators
(`omk.admin`, `omk.admin2`, `omk.admin3`), one officer (`omk.officer`) and three registrars
(`omk.registrar1` to `omk.registrar3`), and the same with the prefix `oik.` for the nurses'
chamber. Running it again creates only the accounts that are missing.

The command prints a random initial password for each account and also saves them in
`data/initial-staff-accounts.txt`, which Git ignores. The passwords exist only on your
machine and are different on every installation. Each account chooses a new password
and enrols an authenticator at its first sign-in.

A licence action needs two people, so the walkthrough uses two registrars, each in
its own browser window. The first sign-in of an account has three screens.

1. Open [the chamber office](http://localhost:23000/issuer) in a normal browser window.
   Enter the username `omk.registrar1` and its initial password, and choose **Sign in**.
2. **Choose your own password.** At least 12 characters, different from the username and
   from the initial password. Choose **Save the password**.
3. **Set up two-factor sign-in.** In the authenticator app, add an account and scan the
   QR code on the screen, or type the key shown beside it. Enter the 6-digit code the
   app shows and choose **Confirm and sign in**.
4. Open the same address in a private window and repeat steps 1 to 3 for `omk.registrar2`.
   The app then holds two entries, one per account. Each account has its own codes.
5. Keep a separate signed-out browser window ready for the hospital.

Later sign-ins ask for the password and then a code. An approval asks for a code again.
A code changes every 30 seconds and works once. If the office says the code was already
used, wait for the next one.

### 3.2 Register a new doctor

As the first registrar, open [Propose a licence](http://localhost:23000/issuer/new).
Use a new fictional example, leaving the seeded records intact.

| Field | Value |
|---|---|
| Full name | Teuta Gashi |
| Licence number | OMK-100042 |
| Profession | Specialist doctor |
| Specialty | Cardiology |
| Valid from | 2 November 2026 |
| Valid until | 1 November 2031 |

The licence number field already holds the next free number. Replace it with the number
above. If that number is already in use, choose the next unused number.
Use the same number for the rest of the walkthrough.

1. Choose **Send for approval**. The proposal is pending and the public record does not yet exist.
2. As the second registrar, open [Approvals](http://localhost:23000/issuer/approvals).
   Choose **Approve…**, enter the current code of `omk.registrar2` and select **Approve and issue**.
3. Wait a few seconds for **The licence was issued**. The licence has its first version.
4. In the public window, check the number. Download the licence file and keep it unchanged.

### 3.3 Check the same file after revocation

1. The first registrar opens the new licence and selects **Propose revocation**.
   Choose **Disciplinary decision** and confirm.
2. The second registrar opens [Approvals](http://localhost:23000/issuer/approvals) and
   selects the licence number in the waiting list. On the licence page, choose **Approve…**,
   enter the current code and select **Approve and record**.
   If the previous approval used the current code, wait for the next one.
3. After **Approved and recorded**, return to the public register.
4. Choose **Check a licence file instead** and open the unchanged file from the previous step.

**Expected result** — **Licence revoked** and a notice that the file is an older version.
An inability to reach the chain should produce an inconclusive check.

## 4. How the Registry is used

The Kosovo Chamber of Nurses (OIK) and the Kosovo Chamber of Doctors (OMK)
each have a separate Compellio Registry and wallet. Both use one local chain.

| Operation | Registry action |
|---|---|
| Issue | Create a Tokenised Asset Record through `POST /TAR`. |
| Change status | Send the complete next version through `PUT /TAR/{id}`. |
| Look up a number | Find records under the issuer profile using `POST /TAR/find`. |
| Read | Fetch the current record or a specified historical version. |

The API prefix is `/api/v1`. The server serializes writes per Registry.
The Registry stores the payload and deploys a contract for each record.
The contract holds a SHA-256 fingerprint for each version.

The application sends canonical JSON so the browser can reproduce the fingerprint.
It reads the latest version count from the contract and checks the issuer’s deployment
address, ownership and profile. Registry version 1 maps to contract entry 0.

The image is pinned to **v0.0.9**, the current release (linux/amd64 and linux/arm64).
The project was built on v0.0.5 because v0.0.6 and v0.0.7 returned HTTP 500 for every
update, and revocation depends on a working update. Compellio fixed this in v0.0.8.
On 12 December 2026 the full unit and integration suites passed on v0.0.9.
The app accepts TAR ids in both spellings (v0.0.5 without `0x`, later versions with it).

### 4.1 Run on a testnet

The demo runs on a local chain. On 12 December 2026 the same stack also ran on
Etherlink Shadownet (chain 127823) with one new wallet per chamber. The seed recorded
all 14 licences and nine events there. The browser check of a revoked licence passed,
and an independent hash of every record matched its contract.

| Chamber | Wallet on Shadownet |
|---|---|
| Nurses (OIK) | [0xd96679f3908Dc15a685750ec53F14c6c17B8a8F4](https://shadownet.explorer.etherlink.com/address/0xd96679f3908Dc15a685750ec53F14c6c17B8a8F4) |
| Doctors (OMK) | [0x68C21cD8BeA0de961ef9e25Dfd303cE1eA9A003E](https://shadownet.explorer.etherlink.com/address/0x68C21cD8BeA0de961ef9e25Dfd303cE1eA9A003E) |

Three of the nurses' writes reached the chain after the Registry had stopped waiting
and answered “Contract deployment failed”. The app reported each one and wrote nothing
wrong. Running the seed again completed the set. To repeat the run, `.env.example`
lists every setting a testnet changes.

### 4.2 What the result establishes

A match establishes integrity relative to the configured chamber and chain.
The local app provides the wallet list and relays chain reads. A deployment with
independent verification would require separately published wallet addresses and
a trusted chain connection.

Check the name against identification. The optional iPhone presentation proves
possession of a registered key. Good-standing certificates separately disclose
active measures to people who hold the private link.

## 5. Stop or resume

| Task | Command |
|---|---|
| Stop the stack and retain data | `npm run stack:down` |
| Resume an existing installation | `npm run stack:up` |
| Follow application logs | `npm run stack:logs` |
| Check existing demo records and add missing ones | `npm run stack:seed` |

Rerunning the seed checks the examples against their original expected states.
It reports unexpected changes and leaves them in place.

## 6. Troubleshooting

- **Docker cannot connect.** Start Docker Desktop and wait for its engine to be ready.
- **A port is busy.** Check the local ports below. Avoid stopping an unrelated service.
- **A service fails to start.** Check [health](http://localhost:23000/api/health)
  and the application logs. Both Registries and the chain must be reachable.
- **Linux reports a write error.** Make sure your user owns the local `data` directory.
  Set `APP_UID` and `APP_GID` in `.env` to your numeric user and group IDs, then restart.
- **A code was already used.** Wait for the next authenticator code before approving.

The Docker project is `licenca-judges`. It uses four dedicated Docker volumes
and this folder’s own `data` directory. All published ports bind to loopback.

| Local service | Host port |
|---|---:|
| Website | 23000 |
| Nurses’ Registry | 28080 |
| Doctors’ Registry | 28081 |
| Chain relay | 28545 |
| [Explorer](http://localhost:25100) | 25100 |
| PostgreSQL | 25432 |

Keep the local development wallets on the local chain. Exclude `.env` and `data/`
from any shared copy.

## 7. Optional checks

Once the demo has finished, you can run the following commands in a second terminal.
These checks use the local stack and a separate test database for staff tests.

```sh
npm ci
npm run typecheck
npm run lint
npm test -- tests/unit tests/integration/verify-live.test.ts
```

The live verification suite reads the seeded records, checks their history against
the chain and tests altered files. The full integration suite also creates records,
so run it only on a disposable installation.

The Registry client and write queue live in [src/lib/registry](src/lib/registry).
The [verifier](src/lib/licence/verify.ts) computes the verdict.
The [server service](src/lib/server/service.ts) handles issuance and status changes.

## 8. Optional iPhone app

The web demo works independently. To try the iOS app in Simulator, open
`ios/Licenca/Licenca.xcodeproj` in Xcode. In the Debug scheme, add
`-LicencaLocalBaseURL http://localhost:23000` to the launch arguments.
The [Swift package](ios/LicencaKit/README.md) contains the native verification code.
