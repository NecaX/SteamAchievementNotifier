import { ipcRenderer } from "electron"
import fs from "fs"
import path from "path"
import { sanhelper } from "./sanhelper"
import { log } from "./log"
import { steam } from "./steam"
import { sanconfig } from "./config"
import { sanachievement } from "./achievement"
import { utils } from "./utils"
import { sannotify } from "./notify"

declare global {
    interface Window {
        client: any
        cachedata: any,
        localised: Map<string,LocalisedObj>,
        runninggametimers: any
    }
}

const blacklist = new Map<number,string>([
    [1182480,"EASteamLauncher"]
])

const logged = {
    activeuser: false
}

// Blacklisted/excluded AppIDs already logged, so the supervisor loop only logs them once per launch
const skipped = new Set<number>()

log.init("WORKER")
sanhelper.errorhandler(log)

log.write("INFO",sanhelper.initlogger(path.join(sanhelper.appdata,"logs"),"sanhelperworker.log",true))

window.localised = new Map<string,LocalisedObj>()

const idleinfo = (): WorkerInfo => ({
    appid: 0,
    gamename: null,
    steam3id: undefined,
    achnum: undefined,
    allunlocked: undefined,
    ra: false
})

// One tracker per running game. Notifications work for every tracker, but the single-game UI (Game Display, Stats/Game Timer windows, tray)
// follows the "primary" tracker: the most recently started game, falling back to another running game when it exits
type Tracker = {
    info: WorkerInfo,
    stats: StatsObj,
    cache: Achievement[],
    ready: boolean,
    loggedbin: boolean
}

const trackers = new Map<number,Tracker>()
let runningids = new Set<number>()

// Always point at the primary tracker's objects (or idle placeholders), so IPC handlers below report the primary game
let statsobj: StatsObj = { appid: 0, gamename: null }
let workerinfo: WorkerInfo = idleinfo()

ipcRenderer.on("appid",() => ipcRenderer.send("appid",workerinfo))

// `init` is only sent via "stats" IPC event when `statwin` spawns
ipcRenderer.on("stats",(event,init?: boolean) => ipcRenderer.send("stats",statsobj,init))

// Send to `listeners.ts` on spawn, in case `statwin` spawned between worker respawns and did not receive "stats" IPC event
ipcRenderer.send("stats",statsobj)

ipcRenderer.on("gametimer",() => ipcRenderer.send("gametimer",workerinfo))

ipcRenderer.on("steam3id",(event,skipss?: boolean) => workerinfo.steam3id && ipcRenderer.send("steam3id",workerinfo.steam3id,skipss))

const updatestats = (appid: number,stats: StatsObj | null) => {
    const tracker = trackers.get(appid)
    if (!stats || !tracker) return

    Object.assign(tracker.stats,stats)
    workerinfo.appid === appid && ipcRenderer.send("stats",statsobj,true)
}

ipcRenderer.on("steamlang",async () => {
    for (const [appid,tracker] of trackers) {
        tracker.ready && updatestats(appid,await utils.stats.update(tracker.info,tracker.cache))
    }
})

// Names of all tracked games, shown one per line in the main window's Game Display
const sendgamelist = () => ipcRenderer.send("gamelist",[...trackers.values()].filter(tracker => tracker.ready).map(tracker => tracker.info.gamename || `AppID ${tracker.info.appid}`))

sendgamelist() // Clears any stale list from a previous Worker process

const setprimary = (tracker: Tracker | null) => {
    // Stop the previous game's Game Timer before switching, as it only supports one game at a time
    if (workerinfo.appid && tracker) {
        workerinfo = idleinfo()
        ipcRenderer.emit("gametimer")
    }

    workerinfo = tracker?.info ?? idleinfo()
    statsobj = tracker?.stats ?? { appid: 0, gamename: null }
    window.cachedata = tracker?.cache

    ipcRenderer.send("stats",statsobj,!!tracker?.stats.achievements)
    ipcRenderer.send("workeractive",!!tracker)
    ipcRenderer.emit("appid",null,workerinfo)
    ipcRenderer.emit("gametimer")
    sendgamelist()
}

const drop = (appid: number) => {
    trackers.delete(appid)
    sendgamelist()

    // Last game exited: restart the Worker as before (resets state and clears the cached `gameicon.png`)
    if (!trackers.size) {
        workerinfo.appid === appid && setprimary(null)
        return ipcRenderer.send("validateworker")
    }

    if (workerinfo.appid !== appid) return

    setprimary([...trackers.values()].filter(tracker => tracker.ready).pop() ?? null)
}

const startidle = () => {
    log.write("INFO","Idle loop started")
    ipcRenderer.send("workeractive",false)

    setInterval(() => {
        try {
            const { pollrate, noiconcache, exclusions, inclusionlist } = sanconfig.get().store
            const games = (process.platform === "linux" ? steam.getrunninggames(sanhelper.steampath) : sanhelper.allgames).filter(game => game.appid)
            runningids = new Set(games.map(game => game.appid))

            for (const appid of skipped) !runningids.has(appid) && skipped.delete(appid)
            if (!games.length) logged.activeuser = false

            for (const { appid, gamename } of games) {
                if (trackers.has(appid) || skipped.has(appid)) continue

                if (blacklist.has(appid)) {
                    const appname = blacklist.get(appid)
                    log.write("INFO",`AppID ${appid}${appname ? ` (${appname})` : ""} is blacklisted`)
                    skipped.add(appid)
                    continue
                }

                const match = inclusionlist ? !exclusions.includes(appid) : exclusions.includes(appid)

                if (match) {
                    log.write("INFO",`AppID ${appid} ${inclusionlist ? "not in In" : "in Ex"}clusion List`)
                    skipped.add(appid)
                    continue
                }

                const allusers = steam.getallusers(sanhelper.steampath)
                const user = steam.getcurrentuser(allusers,sanhelper.activesteamuser)

                if (!user) {
                    if (!logged.activeuser) {
                        log.write("WARN","No active Steam user found")
                        logged.activeuser = true
                    }

                    return
                }

                log.write("INFO",`AppID ${appid} detected - initialising...`)

                trackers.set(appid,{
                    info: { ...idleinfo(), appid, gamename },
                    stats: { appid, gamename: gamename ?? null },
                    cache: [],
                    ready: false,
                    loggedbin: false
                })

                const appinfo: AppInfo = {
                    appid,
                    gamename,
                    pollrate: typeof pollrate !== "number" ? 250 : (pollrate < 50 ? 50 : pollrate),
                    noiconcache: noiconcache
                }

                ;(async () => await startsan(user,appinfo))()
            }
        } catch (err) {
            log.write("WARN",(err as Error).message)
        }
    },1000)
}

const startsan = async (user: SteamUser,appinfo: AppInfo) => {
    const { appid } = appinfo
    const tracker = trackers.get(appid)
    if (!tracker) return

    try {
        const { steam3id, steam64id, personaname } = user
        const { gamename, pollrate, noiconcache } = appinfo

        // Handles game exits if `UserGameStats_<steam3id>_<appid>.bin` cannot be found and triggers early return
        if (!runningids.has(appid)) {
            log.write("INFO",utils.game.createinfo({
                gamename: gamename ?? "???",
                appid,
                pollrate: pollrate ?? 250
            },"exited"))
            
            drop(appid)
            return
        }
        
        const statsdir = path.join(sanhelper.steampath,"appcache","stats")
        const binfiles = {
            userstats: path.join(statsdir,`UserGameStats_${steam3id}_${appid}.bin`),
            schema: path.join(statsdir,`UserGameStatsSchema_${appid}.bin`)
        }

        for (const binfile of Object.values(binfiles)) {
            if (!fs.existsSync(binfile)) {
                if (!tracker.loggedbin) {
                    log.write("INFO",`"${binfile}" not found - retrying...`)
                    tracker.loggedbin = true

                    !workerinfo.appid && ipcRenderer.send("nostats",{ appid, gamename, achnum: 0 } as WorkerInfo) // If no stats file for the current AppID exists, set `sanlogo_inactive` icon in `listeners.ts`
                }
                
                setTimeout(() => startsan(user,appinfo),1000)
                return
            }
        }

        const mtime = {
            previous: fs.statSync(binfiles.userstats).mtimeMs,
            current: -1
        }
        
        const [userstats,schema] = [binfiles.userstats,binfiles.schema].map(binfile => steam.getbinarydata(binfile))
        log.write("INFO",`Achievement data for ${personaname} (${steam3id}) parsed successfully`)

        let cache = await sanachievement.cachedata(appid,userstats,schema)
        tracker.cache = cache

        log.write("INFO",utils.game.createinfo({
            gamename: gamename ?? "???",
            appid,
            pollrate: pollrate ?? 250
        },"started"))

        // ipcRenderer.on("addtosteam",(event,imgpath: string,width: number,height: number) => {
        //     try {
        //         client.screenshots.addScreenshotToLibrary(imgpath,width,height)
        //         log.write("INFO",`"${imgpath}" added to Steam successfully`)
        //     } catch (err) {
        //         log.write("WARN",`Unable to add media to Steam: ${(err as Error).message}`)
        //     }
        // })

        Object.assign(tracker.info,{
            appid: appid,
            steam3id: steam3id,
            achnum: cache.length,
            gamename: gamename,
            allunlocked: cache.every(ach => ach.unlocked)
        })

        tracker.ready = true
        setprimary(tracker)
        ;(async () => updatestats(appid,await utils.stats.update(tracker.info,cache)))()

        let processing = false

        const gameloop = async () => {
            if (!runningids.has(appid)) {
                log.write("INFO",utils.game.createinfo({
                    gamename: gamename ?? "???",
                    appid,
                    pollrate: pollrate ?? 250
                },"exited"))

                clearInterval(timer)
                drop(appid)
                
                return
            }

            try {
                mtime.current = fs.statSync(binfiles.userstats).mtimeMs
            } catch {
                return
            }

            if (mtime.current === mtime.previous) return

            if (!cache.length) {
                log.write("WARN",`AppID ${appid} has no achievements`)
                return
            }
            
            if (processing) return
            processing = true

            let live: Achievement[]

            try {
                const [userstats,schema] = [binfiles.userstats,binfiles.schema].map(binfile => steam.getbinarydata(binfile))
                live = await sanachievement.cachedata(appid,userstats,schema)
            } catch (err) {
                log.write("WARN",`Unable to read achievement data: ${(err as Error).message}`) // Likely mid-write: mtime.previous is not updated, so the next tick retries
                return
            } finally {
                processing = false
            }

            mtime.previous = mtime.current

            const unlocked = sanachievement.checkunlockstatus(cache,live)
            if (!unlocked.length) return

            cache = live
            tracker.cache = live
            if (workerinfo.appid === appid) window.cachedata = live
            
            const config = sanconfig.get()
            const { rarity, semirarity, trophymode, lang } = config.store

            const liveunlocked = live.filter(achievement => achievement.unlocked).length
            let numunlocked = liveunlocked - unlocked.filter(a => a.unlocked).length
            
            for (const achievement of unlocked) {
                achievement.unlocked && numunlocked++

                try {
                    const unlocktime = Date.now()
                    achievement.unlocktimestamp = achievement.unlocked ? unlocktime : -1
                    
                    const valid = achievement.percent >= 0 // -1: Percentages unavailable
                    const type = valid && achievement.percent <= rarity ? "rare" : (trophymode && valid && achievement.percent <= semirarity && achievement.percent > rarity ? "semi" : "main")
                    const localised = await utils.localised.obj(appid,steam3id,achievement)

                    const notify = sannotify.show(appid,{
                        type,
                        gamename: gamename ?? "???",
                        steam3id,
                        apiname: achievement.apiname,
                        name: localised.name ?? achievement.name,
                        desc: localised.desc ?? achievement.desc,
                        unlocked: achievement.unlocked,
                        hidden: achievement.hidden,
                        percent: achievement.percent,
                        icon: (noiconcache ? await sanachievement.geticon(appid,achievement.icon) : achievement.icon) ?? sanhelper.setfilepath("img","sanlogosquare.svg"),
                        achnum: {
                            unlocked: numunlocked,
                            total: live.length
                        }
                    })

                    sanhelper.devmode && console.log(notify)
                    log.write("INFO",`Unlocked "${notify.type}" achievement: "${notify.apiname}"`)

                    ;(async () => {
                        tracker.stats.achievements = !config.get("steamlang") ? live : await Promise.all(
                            live.map(async achievement => {
                                const achievementcopy = { ...achievement }
                                const localised = window.localised.get(`${appid}_${achievementcopy.apiname}`) || await utils.localised.obj(appid,steam3id,achievementcopy)
        
                                for (const key of Object.keys(localised)) {
                                    achievementcopy[key as "name" | "desc"] = localised[key as "name" | "desc"] || achievementcopy[key as "name" | "desc"]
                                }
                
                                return achievementcopy
                            })
                        )
                    })()
                } catch (err) {
                    log.write("ERROR",`Unable to show notification for "${achievement.apiname}": ${(err as Error).message}`) // Catch achievement/notification errors here to prevent skipping subsequent "set"/"plat" notifications, or restarting the Worker upon failure
                }
            }
            
            const allunlocked = live.every(achievement => achievement.unlocked)
            tracker.info.allunlocked = allunlocked
            workerinfo.appid === appid && ipcRenderer.emit("gametimer")

            if (config.get("setplat") && !allunlocked) {
                for (const groupid of sanachievement.getcompletedsets(live,unlocked)) {
                    const setname = sanachievement.getsetname(schema,appid,groupid,lang)
                    
                    const setplatnotify = sannotify.show(appid,{
                        type: "set",
                        gamename: gamename ?? "???",
                        steam3id,
                        apiname: `PLAT_SET_${groupid}`,
                        name: setname,
                        setname,
                        achnum: {
                            unlocked: numunlocked,
                            total: live.length
                        }
                    })

                    sanhelper.devmode && console.log(setplatnotify)
                    log.write("INFO",`Completed achievement set: "${setplatnotify.setname}"`)
                }
            }

            if (allunlocked) {
                const platnotify = sannotify.show(appid,{
                    type: "plat",
                    gamename: gamename ?? "???",
                    steam3id,
                    apiname: "PLAT_NOTIFICATION",
                    name: "100%",
                    achnum: {
                        unlocked: live.length,
                        total: live.length
                    }
                })

                sanhelper.devmode && console.log(platnotify)
                log.write("INFO",`Completed game: "${platnotify.gamename ?? "???"}"`)

            }
        }

        const timer = setInterval(gameloop,pollrate ?? 250)
    } catch (err) {
        log.write("ERROR",`Error tracking achievement data for AppID ${appid}: ${(err as Error).message}`)
        log.write("WARN",`Retrying AppID ${appid} in 5 seconds...`)
        setTimeout(() => drop(appid),5000) // Supervisor loop re-detects and restarts the tracker without affecting other running games
    }
}

startidle()