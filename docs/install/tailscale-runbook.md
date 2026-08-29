# Tailscale Venue Install Runbook

**Audience:** the install engineer standing in the church.
**Time:** 20–30 minutes, most of it waiting on the church's IT contact.
**You do not need to be a developer to run this.** Every command below is
copy-paste.

---

## What you are actually building

Production AIO's own RCP control handles the common 80% of console work —
faders, mutes, sends, scene recall — over the app's native path. It does not
cover the deep stuff: full parametric EQ curves, compressor detail, routing
matrices. For that last 20% the remote operator runs the console vendor's own
app (X32-Edit, TF Editor, CL/QL Editor, SQ4You, Qu-Pad) exactly as if they were
standing at the desk.

Those vendor apps expect to be on the same LAN as the console. They will not be.
Tailscale is what closes that gap: it puts the operator's laptop and the church's
booth PC on one private network, and the ACL narrows that network down to a
single console IP and port.

```
  Operator's laptop                                 Church booth
  ┌────────────────────────┐                    ┌──────────────────────────┐
  │  X32-Edit / TF Editor  │                    │  Beelink SER8            │
  │  tag:paio-operator     │═══ Tailscale ═════▶│  tag:paio-venue          │
  └────────────────────────┘   encrypted, via   └───────────┬──────────────┘
                               the ACL only                 │ church LAN
                                                            ▼
                                                   ┌──────────────────┐
                                                   │  Audio console   │
                                                   │  192.168.x.x     │
                                                   └──────────────────┘
```

> **The two paths are not always simultaneous.** On **Yamaha CL / QL**, opening
> the vendor Editor **evicts PAIO's own RCP connection** — the console accepts
> one control client and the Editor takes it. There is no workaround and a
> keepalive does not help. On every other supported desk the two coexist; Qu is
> the best case, where the MIDI connection is additional to the Qu-Pad app
> slots. Tell the CL/QL customer this during the install, so nobody discovers it
> mid-service.

The important property: **the operator can reach the console's control port and
nothing else.** Not the church's file server, not their cameras, not their
office PCs. That is the ACL's job, and it is Step 5 — the install is not
finished until that rule exists.

---

## Prereqs — confirm before you start

Tick all four. If any is missing, stop and sort it out first; every one of them
causes a confusing failure later.

- [ ] **The Beelink is on the church LAN** — plugged into the same switch as the
      audio console, or on the same Wi-Fi. Wired is strongly preferred.
- [ ] **The Beelink has working internet.** Open a browser on it and load any
      page. Tailscale needs outbound HTTPS (443) and ideally UDP 41641.
- [ ] **A church volunteer or IT contact is present** with the ability to say
      yes to network questions, and ideally the Wi-Fi/switch password. You will
      need them for Step 4.
- [ ] **You have the console's make and model written down** — you need it to
      pick the right port in Step 5.

> **On church firewalls:** most church networks are a flat consumer router and
> this all just works. If they run a managed firewall with outbound filtering,
> Tailscale needs `*.tailscale.com` on 443 outbound and UDP 41641. If UDP is
> blocked, Tailscale still connects via a relay (DERP) — slower, but the vendor
> apps remain usable. Ask the IT contact up front rather than debugging it
> later.

---

## Step 1 — Get the auth key

The auth key is what lets the Beelink join the PAIO tailnet without anyone
logging into a browser on it. **Generate a fresh one per install.** Do not reuse
a key across churches, and do not paste one into a chat or ticket.

1. Go to **https://login.tailscale.com/admin/settings/keys** — the PAIO tailnet,
   not a personal one. Check the tailnet name in the top-left before you click
   anything.
2. Click **Generate auth key…**
3. Set it up like this:

   | Field | Set it to | Why |
   |---|---|---|
   | **Description** | `<church-slug> install <date>` | So you can find and revoke it later |
   | **Reusable** | **Off** | Single-use. A leaked key can then only be used once, and only before you use it |
   | **Expiration** | **1 day** (or the shortest offered) | You are about to use it. It should not outlive today |
   | **Ephemeral** | **On** | The node auto-removes itself from the tailnet if it goes offline for good, so old churches don't accumulate as dead entries |
   | **Pre-approved** | **On** | Otherwise the machine sits in a "needs approval" state and nothing works until someone clicks approve |
   | **Tags** | `tag:paio-venue` | **Required.** The ACL grants access by tag. An untagged machine is invisible to the operator's rules |

4. Click **Generate key** and copy it. **This is the only time it is shown.**

> ![Screenshot placeholder: Tailscale admin console → Settings → Keys → Generate
> auth key dialog, with Reusable off, Ephemeral on, Pre-approved on, and
> tag:paio-venue selected in the Tags field.](./img/tailscale-generate-key.png)

**Treat the key like a password.** It goes into a terminal on the venue box and
nowhere else. The install script never prints it, never logs it, and scrubs it
out of any error output — but that protection ends at your clipboard.

> **Ephemeral + unattended:** an ephemeral node removes itself after roughly 30
> minutes offline. That is what you want for a box that might get returned or
> re-imaged. It also means a church that unplugs the Beelink for a week comes
> back as a **new node with a new Tailscale IP**, which breaks an ACL rule
> written against the old IP. For a permanent install, prefer host-alias rules
> keyed to the MagicDNS name (Step 5) over raw IPs, or use a non-ephemeral key
> and remove the node by hand at end of contract. See Troubleshooting.

---

## Step 2 — Run the install script

On the Beelink. Get the PAIO repo onto the box (or just copy the two files in
`scripts/` — the script has no dependencies beyond `curl`).

### Linux (Ubuntu / Debian)

```bash
TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/tailscale-install.sh --hostname firstbaptist-booth
```

### Windows — from an **elevated** PowerShell ("Run as Administrator")

```powershell
$env:TAILSCALE_AUTHKEY = "tskey-auth-..."
powershell -ExecutionPolicy Bypass -File scripts\tailscale-install.ps1 -TailnetHostname firstbaptist-booth
```

### macOS

```bash
TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/tailscale-install.sh --hostname firstbaptist-booth
```

**Always pass `--hostname` / `-TailnetHostname`** using the convention
`<church-slug>-booth`. Two churches that both end up named `beelink` become
`beelink-1` and `beelink-2` in the admin console, and sooner or later someone
connects to the wrong church.

The script installs Tailscale from the official channel, starts the daemon,
joins the tailnet tagged `tag:paio-venue`, verifies, and writes a log to
`~/.productionaio/tailscale-install.log`.

**It is safe to re-run.** If something goes wrong halfway, fix the cause and run
the exact same command again — it converges on the right state rather than
stacking up broken config.

To see what it would do without touching anything, add `--dry-run`.

### If the console is on a different subnet

Only if Step 4 shows the console on a *different* subnet than the Beelink:

```bash
TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/tailscale-install.sh \
    --hostname firstbaptist-booth \
    --advertise-routes 192.168.10.0/24
```

This is a chicken-and-egg with Step 4 — you often don't know the console's
subnet until after the box is up. That is fine: run Step 2 plain, do Step 4,
and if you need a route, **re-run Step 2 with `--advertise-routes`**. Re-running
is expected and safe. You will need a second auth key if the first was
single-use, or the box will already be joined and can simply be re-upped.

---

## Step 3 — Verify and record

The script ends with a block like this:

```
========================================================================
  RECORD THIS IN THE CUSTOMER RECORD
========================================================================
  Machine name (tailnet) : firstbaptist-booth.tailXXXXX.ts.net
  Tailscale IPv4         : 100.101.102.103
  Tags                   : tag:paio-venue
  ...
========================================================================
```

**Copy all of it into the customer record now, while you are standing there.**
The Tailscale IP and the machine name are what every later step and every
support call depend on.

Double-check by hand:

```bash
tailscale status
```

You want to see this machine listed, with a `100.x.y.z` address.

**If the Tags line says `(none — see warning above)`, stop.** The key was
generated without `tag:paio-venue`. The box is on the tailnet but the operator's
ACL will never match it. Go back to Step 1, make a properly tagged key, and
re-run Step 2.

---

## Step 4 — Identify the console

Now find the audio console on the church LAN. **This is where you need the IT
contact or the church's tech volunteer.**

Get the console's IP from its own front panel first — it is faster than
scanning, and it is authoritative:

| Console | Where to find its IP |
|---|---|
| Behringer X32 / Midas M32 | `Setup` → `Network` |
| Yamaha TF series | `Setup` → `Network` |
| Yamaha CL / QL | `Setup` → `Network` → `For Device Control` |
| Allen & Heath SQ | `Setup` → `Network` (or `Utility` → `Control`) |
| Allen & Heath Qu | `Setup` → `Network` |

Then, **from the Beelink**, confirm it answers:

```bash
ping 192.168.10.50
```

You want replies. Then note whether the Beelink is on the same subnet:

```bash
# Linux / macOS
ip addr show | grep "inet "        # Linux
ifconfig | grep "inet "            # macOS
```
```powershell
# Windows
ipconfig
```

- **Same subnet** (Beelink `192.168.10.x`, console `192.168.10.50`) → nothing
  extra needed. In Step 5 you will grant access to the **Beelink's Tailscale
  IP** on the console port.
- **Different subnet** (Beelink `192.168.1.x`, console `192.168.10.50`) → go
  back and re-run Step 2 with `--advertise-routes 192.168.10.0/24`, then
  **approve the route** in the admin console (Machines → the booth PC → *Edit
  route settings* → check the route). In Step 5 you grant access to the
  **console's LAN IP**.

**Record the console IP, its subnet, and the make/model in the customer record.**

If ping fails: the console is on a VLAN the Beelink cannot see, or it is on
Wi-Fi guest isolation, or it is simply off. That is an IT-contact conversation,
not a Tailscale problem.

---

## Step 5 — Configure the ACL

This is the step that makes the install *safe* rather than just *connected*.
Until this rule exists, the operator cannot reach the console at all — and if
you write it too broadly, they can reach the whole church network.

### 5a. Look up the port

| Console | Port | Vendor app |
|---|---|---|
| Behringer X32 / Midas M32 | `10023/udp` | X32-Edit |
| Yamaha TF series | `50368/tcp` | TF Editor |
| Yamaha CL / QL | `50368/tcp` | CL/QL Editor |
| Allen & Heath SQ | `51325/tcp` | SQ4You / SQ-MixPad |
| Allen & Heath Qu | `51325/tcp` | Qu-Pad |

Firmware revisions do move these. If Step 7 fails on a port that "should" work,
check the console's network page for the actual control port.

**Coexistence with PAIO's native control**, worth knowing before you demo:

| Console | Vendor app open at the same time as PAIO control? |
|---|---|
| Behringer X32 / Midas M32 | Yes |
| Allen & Heath Qu | Yes — Qu-Pad slots are separate from the MIDI connection |
| Allen & Heath SQ | Yes |
| Yamaha TF | Yes |
| Yamaha CL / QL | **No — the Editor evicts PAIO's RCP client** |

### 5b. Add the rule

Go to **https://login.tailscale.com/admin/acls**. The full commented template
lives at [`tailscale-acl-template.hujson`](./tailscale-acl-template.hujson) —
that file is the source of truth; this is the short version.

Add a host alias and a grant. **Same-subnet** case (most common) — the console
is reached through the booth PC, so target the booth PC's Tailscale IP:

```jsonc
"hosts": {
  "firstbaptist-booth": "100.101.102.103",   // from the Step 3 printout
},

"grants": [
  {
    "src": ["tag:paio-operator"],
    "dst": ["firstbaptist-booth"],
    "ip":  ["tcp:50368"],                    // this console's port only
  },
]
```

**Different-subnet** case — the booth PC advertises a route, so target the
console's own LAN IP:

```jsonc
"hosts": {
  "firstbaptist-console": "192.168.10.50",   // the console's LAN IP
},

"grants": [
  {
    "src": ["tag:paio-operator"],
    "dst": ["firstbaptist-console"],
    "ip":  ["udp:10023"],                    // X32
  },
]
```

Read the grant as a sentence: *devices tagged `paio-operator` may reach
`firstbaptist-console` on UDP 10023, and nothing else.* Everything not written
down is denied by default — that is exactly the property you want.

### 5c. Add a test, then save

In the same file, add this church to `"tests"`. Tailscale runs these on every
save and **refuses to save a policy that breaks them** — it is the cheapest
guard you will ever get against a future edit quietly opening a church up:

```jsonc
"tests": [
  {
    "src":    "tag:paio-operator",
    "accept": ["firstbaptist-console:10023"],
    "deny":   ["firstbaptist-booth:3389", "192.168.10.1:80"],
  },
]
```

Click **Save**. If Tailscale rejects the save, read the error — it is telling
you the rule does not do what you think it does. Fix it before moving on.

### 5d. Disable key expiry on the venue machine

**Machines → the booth PC → ⋯ → Disable key expiry.**

Node keys expire (default 180 days). A church whose key expires drops off the
tailnet mid-service with nobody onsite who can re-authenticate it. Do this on
every permanent install. It is a per-machine setting and cannot be set from the
ACL file.

---

## Step 6 — Operator connects

On the **operator's own machine** (this is a one-time setup per operator, not
per church):

1. Install Tailscale and sign in to the PAIO tailnet.
2. That device must carry `tag:paio-operator`. Either an admin sets the tag in
   **Machines → the device → ⋯ → Edit ACL tags**, or the operator joins using an
   auth key generated with that tag.
3. Confirm: `tailscale status` shows their machine, and the admin console shows
   the tag on it.

Once tagged, the ACL from Step 5 applies immediately — no restart, no re-auth.
Adding a new church is an ACL edit, not an operator-side change.

---

## Step 7 — Sanity check, from the operator side

Do this **with the operator on the phone before you leave the building.** A
failure found now is five minutes; found next Sunday it is a service.

```bash
# 1. Is the venue box up?
tailscale ping firstbaptist-booth

# 2. Is the console port actually reachable?
nc -zv 100.101.102.103 50368        # same-subnet case: booth PC's tailnet IP
nc -zv 192.168.10.50 10023          # routed case: console's LAN IP
```

`nc -zv` should report the connection succeeded.

> **UDP consoles (X32/M32 on 10023):** `nc -zv` on a UDP port is not a real
> test — UDP has nothing to confirm with, so it reports success almost
> regardless. Add `-u` (`nc -zvu ...`) and treat the result as weak evidence.
> For an X32 the **only** test that means anything is step 3 below: open
> X32-Edit and see whether the desk appears.

**3. The test that actually counts:** open the vendor app — X32-Edit, TF Editor,
whichever — and connect it to the IP you just tested. Use the manual / "connect
by IP" option; the app's auto-discovery scans the local LAN by broadcast and
will **never** find a console across Tailscale. This is normal and is not a
fault.

Move a fader from the operator's app. Confirm it moves on the desk. **That** is
a finished install.

> **On CL / QL, expect PAIO's own control to drop the moment the Editor
> connects.** That is the console's one-client limit, not a fault in this
> install, and it is expected behaviour — do not spend time debugging it. Close
> the Editor and PAIO reconnects. Confirm that round trip in front of the
> customer so they have seen it work, and make sure whoever operates the desk
> knows the two cannot be open at once.

---

## Troubleshooting

### "The auth key was rejected" / key is invalid or expired

The most common failure, and almost always one of:

- **The key was already used.** Keys are single-use unless you ticked Reusable.
  Re-running the script needs a fresh key. Generate another — they cost nothing.
- **The key expired.** Short expiry is deliberate. Generate another.
- **Wrong tailnet.** You generated the key on a personal tailnet, not PAIO.
  Check the tailnet name in the admin console's top-left.
- **You copied a truncated key.** They are long. Re-copy the whole thing.

### The machine joined but has no tags

`tailscale status` works, but the script warned about tags, or the admin console
shows the machine under a user instead of a tag.

The key was generated without `tag:paio-venue`. The box is on the tailnet but no
operator rule will ever match it — grants key off tags. Fix: generate a properly
tagged key (Step 1) and re-run the install, or set the tag by hand in **Machines
→ the device → ⋯ → Edit ACL tags**.

Also check the ACL has a `tagOwners` entry for `tag:paio-venue`. A tag with no
owner cannot be applied at all, and `tailscale up` fails outright.

### Subnet route not advertised (or not approved)

Symptom: the ACL names the console's LAN IP, everything looks right, nothing
connects.

Two separate things must both be true:

1. The booth PC advertises the route — re-run the install with
   `--advertise-routes 192.168.10.0/24`. Confirm with `tailscale status` on the
   booth PC.
2. **A tailnet admin approved it** — Machines → booth PC → *Edit route
   settings* → tick the route.

Step 2 is the one everyone forgets. An unapproved route is silently inert.

If you would rather avoid routes entirely: keep the console on the same subnet
as the Beelink and write the grant against the booth PC's Tailscale IP instead.
Simpler, fewer moving parts, and one less thing to approve.

### ACL misconfigured

Symptoms and causes:

- **`nc` hangs or is refused, ping works.** The grant's port is wrong. Check
  Step 5a against the console's actual network page.
- **Nothing reaches the venue at all.** The operator's device is missing
  `tag:paio-operator`. Check it in the admin console — this is the second most
  common failure after auth keys.
- **`src` and `dst` reversed.** `src` is who is asking (operator), `dst` is what
  they reach (venue). Backwards, it silently denies.
- **You edited the file but did not save**, or the save was rejected by a test.
  The admin console shows the error at the top of the editor.

Use the **Preview** / access-check tool on the ACL page: enter the operator tag
and the destination, and Tailscale tells you whether the current policy allows
it. Faster than guessing.

### MagicDNS conflicts

Symptom: two machines named `beelink`, or a name that resolves to the wrong
church.

Tailscale de-duplicates by appending `-1`, `-2`, and it is very easy to connect
to the wrong venue. Prevention is the `--hostname <church-slug>-booth`
convention in Step 2. To fix an existing one, rename in **Machines → the device
→ ⋯ → Edit machine name**, then update any ACL host alias that referenced the
old name.

Also: if the church runs its own internal DNS with a conflicting search domain,
MagicDNS can lose. Using the raw `100.x.y.z` address always works and is a good
way to tell a DNS problem from a connectivity problem.

### The venue box changed its Tailscale IP

Ephemeral nodes that go offline for a while come back as a *new* node with a new
IP, breaking an ACL rule written against the old one.

- Short term: update the `hosts` entry in the ACL with the new IP.
- Better: write the grant against the MagicDNS name rather than the raw IP, or
  use a non-ephemeral key for permanent installs and remove the node by hand at
  the end of the contract.

### Connection works but is laggy

Check `tailscale status` on the operator side. If the connection shows as
`relay` rather than `direct`, traffic is going through a DERP relay because UDP
41641 is blocked somewhere. It still works — vendor apps are usable over it —
but ask the church's IT contact to allow outbound UDP 41641 for a direct
connection.

---

## Uninstall / transfer

To take a box off the tailnet — decommissioning, or moving hardware to a
different customer:

```bash
bash scripts/tailscale-teardown.sh              # down + logout, leaves the package
bash scripts/tailscale-teardown.sh --remove     # also uninstall Tailscale
```

On Windows, log out with `tailscale logout` from an elevated prompt and remove
Tailscale via Settings → Apps.

**Logging out is the part that matters** when hardware moves between customers.
It destroys the node key, so the box cannot come back up carrying the old
church's identity and ACL scope.

Then, in the admin console:

- **Machines → the old node → Remove.** (Ephemeral nodes clear themselves within
  ~30 minutes; non-ephemeral ones do not.)
- **Delete that church's `hosts` entry, grant, and test** from the ACL. A stale
  grant pointing at a recycled Tailscale IP is how one customer ends up with a
  path to another's equipment.
- **Revoke the install key** if it was reusable (Settings → Keys).

---

## Quick reference card

Print this page or keep it on your phone.

| | |
|---|---|
| **Install (Linux/macOS)** | `TAILSCALE_AUTHKEY=tskey-... bash scripts/tailscale-install.sh --hostname <slug>-booth` |
| **Install (Windows, elevated)** | `$env:TAILSCALE_AUTHKEY="tskey-..."; powershell -ExecutionPolicy Bypass -File scripts\tailscale-install.ps1 -TailnetHostname <slug>-booth` |
| **With subnet route** | add `--advertise-routes 192.168.x.0/24` |
| **Check** | `tailscale status` |
| **Log** | `~/.productionaio/tailscale-install.log` |
| **Teardown** | `bash scripts/tailscale-teardown.sh [--remove]` |
| **Admin — keys** | https://login.tailscale.com/admin/settings/keys |
| **Admin — ACLs** | https://login.tailscale.com/admin/acls |
| **Admin — machines** | https://login.tailscale.com/admin/machines |

**Leave the site with all of this in the customer record:** church slug,
tailnet machine name, Tailscale IP, console make/model, console LAN IP, console
port, whether a subnet route is in use, and the date of install.
