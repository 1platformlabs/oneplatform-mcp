"""Two workspaces for probe-prospecting.mjs: `a` is an administrator, `b` a member. Same env as seed_bench.py."""
import sys,os,json,asyncio
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import seed_bench as s
from bson import ObjectId
async def main():
    db=s._db(); out={}
    for t in ("E2E-PTG-1","E2E-PTG-2"):
        s.TAG=t; s.SLUG=t.lower(); f=await s.seed(db); a=ObjectId(f["app_id"])
        await db.App.update_one({"_id":a},{"$set":{"config.prospecting":{"enabled":True,"tracking_enabled":True}}})
        r=await db.Roles.find_one({"app_id":a,"name":"app_admin"}) or {"_id":ObjectId()}
        await db.Roles.update_one({"_id":r["_id"]},{"$setOnInsert":{"app_id":a,"name":"app_admin","permission_ids":[],"created_at":s.NOW}},upsert=True)
        await db.User.update_one({"_id":ObjectId(f["users"]["a"]["id"])},{"$set":{"role_ids":[r["_id"]]}})
        out[t[-1]]=f
    print(json.dumps(out)); await db.client.close()
asyncio.run(main())
