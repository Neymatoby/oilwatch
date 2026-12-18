"""Local operator CLI; shares the private store with the dashboard worker."""
import argparse
import json
from monitoring.service import Monitor


def main():
    parser=argparse.ArgumentParser(description="OilWatch private investigation operations")
    sub=parser.add_subparsers(dest="command",required=True)
    sub.add_parser("health")
    listing=sub.add_parser("incidents")
    listing.add_argument("--id")
    action=sub.add_parser("action")
    action.add_argument("id")
    action.add_argument("action",choices=["acknowledge","investigate","escalate","close"])
    action.add_argument("--owner")
    action.add_argument("--actor",required=True)
    action.add_argument("--findings")
    action.add_argument("--disposition",choices=["actionable","routine","false_positive","unobservable","unresolved"])
    action.add_argument("--hazard",action="append")
    backup=sub.add_parser("backup")
    backup.add_argument("destination")
    args=parser.parse_args()
    monitor=Monitor()
    if args.command=="health":
        print(json.dumps(monitor.store.get_state("monitor_health",{"status":"unavailable"}),indent=2))
    elif args.command=="incidents":
        print(json.dumps(monitor.store.incidents(args.id),indent=2))
    elif args.command=="action":
        try:
            monitor.store.transition(args.id,args.action,args.actor,owner=args.owner,
                findings=args.findings,disposition=args.disposition,hazards=args.hazard)
        except (KeyError,ValueError) as exc:
            parser.error(str(exc))
        print(json.dumps(monitor.store.incidents(args.id)[0],indent=2))
    elif args.command=="backup":
        monitor.store.backup(args.destination)
        print("Private SQLite backup created; protect it with operator evidence access controls.")


if __name__=="__main__":
    main()
