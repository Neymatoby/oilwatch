import copy
import http.server
import importlib.util
import io
import gzip
import json
import os
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import numpy as np
import rasterio
from rasterio.transform import from_origin

from monitoring.quality import (baseline_stats, confidence, normalize_observations,
    screen, thermal_assessment, timestamp)
from monitoring.store import Store
from monitoring.service import Monitor
from monitoring.evidence import coordinate, evaluate, event_class, import_workbook
from monitoring.baselines import temperature_baseline
from analysis.thermal_analysis import _load_geotiff_as_array, detect_anomalies, analyze_site

ROOT = Path(__file__).resolve().parents[1]
NOW = datetime.now(timezone.utc)


def observation(lon=7., lat=5., frp=5., when=None, sensor="N20", conf="nominal"):
    return {"type": "Feature", "geometry": {"type": "Point", "coordinates": [lon,lat]},
            "properties": {"frp": frp, "acq_time": (when or NOW).isoformat(),
                           "confidence": conf, "satellite": sensor, "daynight": "N"}}


ASSETS = [{"asset_id": "test", "name": "Test facility", "coordinates": [7.,5.], "verification_status": "reference"}]
CORRIDORS = [{"type":"Feature", "geometry":{"type":"LineString","coordinates":[[6.9,5],[7.1,5]]},"properties":{"name":"Reference pipe"}}]


class QualityTests(unittest.TestCase):
    def test_confidence_encodings(self):
        self.assertEqual(confidence("n"), "nominal")
        self.assertEqual(confidence(2,"gee_viirs"), "high")
        self.assertEqual(confidence(2), "unknown")
        self.assertEqual(confidence(95), "unknown")

    def test_acquisition_timezone_required(self):
        self.assertIsNone(timestamp("2026-01-01T12:00:00"))
        self.assertIsNotNone(timestamp("2026-01-01T12:00:00Z"))

    def test_invalid_and_old_observations(self):
        rows=[observation(lon=190),observation(when=NOW-timedelta(days=8)),observation(when=NOW+timedelta(hours=1))]
        valid,rejected=normalize_observations(rows,NOW)
        self.assertEqual(len(valid),0)
        self.assertEqual(len(rejected),3)

    def test_exact_duplicate_removed_not_separate_pass(self):
        first=observation()
        second=observation(when=NOW-timedelta(hours=1))
        valid,_=normalize_observations([first,copy.deepcopy(first),second],NOW)
        self.assertEqual(len(valid),2)

    def test_coordinates_and_frp_are_immutable(self):
        original=observation(lon=7.002,frp=16)
        saved=copy.deepcopy(original)
        features,_=normalize_observations([original],NOW)
        result=screen(features,ASSETS,CORRIDORS)[0]
        self.assertEqual(original,saved)
        self.assertEqual(result["geometry"],original["geometry"])
        self.assertEqual(result["properties"]["frp"],16)
        self.assertFalse(result["properties"]["_isOperationalFlare"])
        self.assertFalse(result["properties"]["_snappedToInfrastructure"])
        self.assertTrue(result["properties"]["review_candidate"])

    def test_low_frp_is_not_suppressed_near_facility(self):
        features,_=normalize_observations([observation(frp=.4)],NOW)
        self.assertTrue(screen(features,ASSETS,CORRIDORS)[0]["properties"]["review_candidate"])

    def test_cloud_or_ordinary_warming_not_a_rupture(self):
        result=thermal_assessment([],35,38,34)
        self.assertEqual(result["cause"],"unknown")
        self.assertNotIn("rupture",result["label"])
        self.assertEqual(thermal_assessment([],None,None,None,False)["incident_type"],"insufficient_data")

    def test_drift_and_other_satellites_not_distinct_cluster(self):
        rows=[observation(),observation(lon=7.001),observation(lon=7.02,sensor="NPP")]
        features,_=normalize_observations(rows,NOW)
        self.assertFalse(any(f["properties"]["_isCluster"] for f in screen(features,ASSETS,CORRIDORS)))

    def test_same_pass_separated_pixels_grouped_without_cause(self):
        features,_=normalize_observations([observation(),observation(lon=7.02)],NOW)
        result=screen(features,ASSETS,CORRIDORS)
        self.assertTrue(result[0]["properties"]["_isCluster"])
        self.assertEqual(result[0]["properties"]["cause"],"unknown")

    def test_historical_pixel_groups_do_not_become_current_incidents(self):
        features,_=normalize_observations([observation(when=NOW-timedelta(days=3)),
            observation(lon=7.006,when=NOW-timedelta(days=3))],NOW)
        result=screen(features,ASSETS,CORRIDORS)
        self.assertTrue(result[0]["properties"]["_isCluster"])
        self.assertFalse(result[0]["properties"]["review_candidate"])
        self.assertIn("not_confirmed",result[0]["properties"]["cluster_interpretation"])

    def test_unrelated_national_and_remote_delta_fires_excluded(self):
        rows=[observation(lon=10,lat=10,frp=5000),observation(lon=7.12,frp=5000),observation(lon=7.002)]
        features,_=normalize_observations(rows,NOW)
        result=screen(features,ASSETS,CORRIDORS)
        self.assertEqual(len(result),1)
        self.assertEqual(result[0]["geometry"]["coordinates"],[7.002,5.])
        self.assertTrue(result[0]["properties"]["oil_gas_scope"]["in_scope"])

    def test_no_assets_means_no_fires_even_inside_delta(self):
        features,_=normalize_observations([observation(frp=1000)],NOW)
        self.assertEqual(screen(features,[],[]),[])

    def test_pipeline_only_and_facility_only_scope(self):
        features,_=normalize_observations([observation(lat=5.005)],NOW)
        self.assertEqual(len(screen(features,[],CORRIDORS)),1)
        features,_=normalize_observations([observation(lon=7.02),observation(lon=7.04)],NOW)
        self.assertEqual(len(screen(features,ASSETS,[])),1)

    def test_power_station_does_not_expand_oil_gas_scope(self):
        features,_=normalize_observations([observation()],NOW)
        self.assertEqual(screen(features,[dict(ASSETS[0],facility_type="power_station")],[]),[])

    def test_historical_flare_reference_uses_one_kilometre_buffer(self):
        features,_=normalize_observations([observation(lon=7.005),observation(lon=7.02)],NOW)
        result=screen(features,[dict(ASSETS[0],facility_type="historical_flare_reference")],[])
        self.assertEqual(len(result),1)

    def test_baseline_needs_independent_days(self):
        current=observation()["properties"]
        rows=[dict(current,acq_time=(NOW-timedelta(days=2)).isoformat(),frp=2) for _ in range(20)]
        self.assertEqual(baseline_stats(rows,current)["status"],"insufficient_data")
        rows=[dict(current,acq_time=(NOW-timedelta(days=d)).isoformat(),frp=2) for d in range(1,15)]
        self.assertEqual(baseline_stats(rows,current)["status"],"available")

    def test_missing_frp_stays_missing(self):
        features,_=normalize_observations([observation(frp=None)],NOW)
        self.assertIsNone(features[0]["properties"]["frp"])


class RasterTests(unittest.TestCase):
    def test_binary_masks_not_rejected_as_temperature(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tmp") as folder:
            path=Path(folder)/"mask.tif"
            with rasterio.open(path,"w",driver="GTiff",width=2,height=2,count=1,dtype="float32",crs="EPSG:4326",transform=from_origin(7,5,.0002,.0002),nodata=-9999) as ds:
                ds.write(np.array([[0,1],[1,-9999]],dtype="float32"),1)
            self.assertEqual(_load_geotiff_as_array(path,"binary_mask").tolist(),[0,1,1])
            self.assertIsNone(_load_geotiff_as_array(path))

    def test_missing_baseline_not_normal(self):
        self.assertEqual(detect_anomalies([35],30,float("nan")).severity,"insufficient_data")

    def test_threshold_argument_is_used(self):
        self.assertFalse(detect_anomalies([33],30,1,threshold_sigma=4).is_anomaly)

    def test_generic_climatology_cannot_trigger_incident(self):
        with tempfile.TemporaryDirectory(dir=ROOT / "tmp") as folder:
            base=Path(folder)
            target=base/"bonny_island"/"modis_thermal"/"2026-10-22"
            target.mkdir(parents=True)
            with rasterio.open(target/"surface.tif","w",driver="GTiff",width=1,height=1,count=1,dtype="float32",crs="EPSG:4326",transform=from_origin(7,5,.01,.01)) as ds:
                ds.write(np.array([[45]],dtype="float32"),1)
            with patch("config.OUTPUT_DIR",base):
                result=analyze_site("bonny_island","2026-10-22")
            self.assertEqual(result["status"],"insufficient_data")


class EvidenceTests(unittest.TestCase):
    def test_ambiguous_coordinates_preserved(self):
        self.assertIsNone(coordinate("4.3839.67","lat")["value"])
        self.assertTrue(coordinate("4.3839.67","lat")["proposals"])

    def test_nonthermal_events_not_positive(self):
        self.assertEqual(event_class("Missing well head accessories")[1],[])
        self.assertEqual(event_class("Gas lift line leaking")[1],[])
        self.assertEqual(event_class("Well on fire")[1],["thermal"])

    def test_empty_validation_is_unavailable_not_perfect(self):
        result=evaluate([])
        self.assertIsNone(result["precision"])
        self.assertIsNone(result["observable_event_recall"])

    def test_event_leakage_rejected(self):
        row={"event_id":"a","group_id":"g","partition":"development","truth":"actionable","predicted":True,"observable":True,"independent_review":True}
        with self.assertRaises(ValueError):
            evaluate([row,dict(row,event_id="b",partition="evaluation")])

    def test_unknown_cases_excluded_and_misses_retained(self):
        row={"event_id":"a","group_id":"a","partition":"evaluation","truth":"actionable","predicted":False,"observable":True,"independent_review":True}
        result=evaluate([row,dict(row,event_id="b",group_id="b",observable=False)])
        self.assertEqual(result["fn"],1)
        self.assertEqual(len(result["excluded"]),1)
        self.assertEqual(result["observable_event_recall"],0)


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.folder=tempfile.TemporaryDirectory(dir=ROOT / "tmp")
        self.store=Store(Path(self.folder.name)/"test.sqlite3")
        features,_=normalize_observations([observation()],NOW)
        self.features=screen(features,ASSETS,CORRIDORS)

    def tearDown(self):
        self.folder.cleanup()

    def test_ingest_acknowledge_investigate_close_and_backup(self):
        self.store.ingest(self.features)
        self.store.ingest(self.features)
        items=self.store.incidents()
        self.assertEqual(len(items),1)
        incident=items[0]
        self.assertFalse(incident["package"]["dispatch_authorized"])
        self.assertEqual(incident["package"]["search_polygon"]["type"],"Polygon")
        self.store.transition(incident["id"],"acknowledge","test",owner="operator")
        self.store.transition(incident["id"],"investigate","test",hazards=["operator supplied hazard"])
        self.store.transition(incident["id"],"close","test",findings="Verified routine combustion",disposition="routine")
        self.assertEqual(self.store.incidents()[0]["status"],"closed")
        backup=Path(self.folder.name)/"backup.sqlite3"
        self.store.backup(backup)
        restored=Store(backup)
        self.assertEqual(restored.incidents()[0]["status"],"closed")
        with restored.db() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM audit").fetchone()[0],4)

    def test_invalid_closure_rejected(self):
        self.store.ingest(self.features)
        with self.assertRaises(ValueError):
            self.store.transition(self.store.incidents()[0]["id"],"close","test")

    def test_context_is_preserved_without_claiming_confirmation(self):
        self.store.ingest(self.features)
        context={"centre":{"lat":5,"lon":7},"geometry_type":"Point","radius_km":1,
                 "period":{"start":NOW.date().isoformat(),"end":NOW.date().isoformat()},
                 "assessment":{"cause":"unknown"},"observations":[]}
        self.store.record_context(context)
        linked=self.store.incidents()[0]["context"]
        self.assertEqual(len(linked),1)
        self.assertIn("not_confirmed",linked[0]["relation"])

    def test_escalation_preserves_record_and_queues_delivery(self):
        self.store.ingest(self.features)
        with self.store.db() as db:
            db.execute("UPDATE incidents SET opened=?",((NOW-timedelta(hours=7)).isoformat(),))
        self.store.escalate_overdue(6)
        self.assertEqual(self.store.incidents()[0]["status"],"escalated")
        self.assertEqual(len(self.store.incidents()[0]["deliveries"]),2)

    def test_scope_migration_removes_legacy_map_history_and_alert_queue(self):
        legacy,_=normalize_observations([observation(lon=10,lat=10)],NOW)
        legacy[0]["properties"].update(review_candidate=True,priority="warning")
        self.store.ingest(legacy)
        fetched=(NOW-timedelta(minutes=5)).isoformat()
        self.store.set_state("viirs_snapshot",{"features":legacy,"fetched_at":fetched,"rule_version":"legacy"})
        with patch("monitoring.service.registry",return_value=ASSETS),patch("monitoring.service.corridors",return_value=CORRIDORS):
            result=Monitor(self.store).snapshot()
        self.assertEqual(result["features"],[])
        self.assertEqual(result["fetched_at"],fetched)
        self.assertEqual(self.store.history(),[])
        self.assertEqual(self.store.incidents(),[])
        with self.store.db() as db:
            self.assertEqual(db.execute("SELECT status FROM outbox").fetchone()[0],"cancelled")

    def test_feed_failure_retains_stale_snapshot_not_mock(self):
        monitor=Monitor(self.store)
        with patch("monitoring.service.registry",return_value=ASSETS),patch("monitoring.service.corridors",return_value=CORRIDORS):
            monitor.run_once([observation()])
        with patch("monitoring.service.fetch_viirs",side_effect=OSError("test failure")):
            with self.assertRaises(OSError): monitor.run_once()
        self.assertEqual(monitor.snapshot()["feed_status"],"stale")
        self.assertEqual(len(monitor.snapshot()["features"]),1)

    def test_outbox_delivery_local_receiver(self):
        received=[]
        class Receiver(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                received.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(202);self.end_headers()
            def log_message(self,*args): pass
        server=http.server.ThreadingHTTPServer(("127.0.0.1",0),Receiver)
        thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        try:
            self.store.ingest(self.features)
            with patch.dict(os.environ,{"OILWATCH_NOTIFICATION_URL":f"http://127.0.0.1:{server.server_port}"}):
                Monitor(self.store).deliver_outbox()
            self.assertEqual(len(received),1)
            self.assertEqual(self.store.incidents()[0]["deliveries"][0]["status"],"accepted")
        finally:
            server.shutdown();server.server_close();thread.join()

    def test_unconfigured_delivery_never_success(self):
        self.store.ingest(self.features)
        with patch.dict(os.environ,{"OILWATCH_NOTIFICATION_URL":""}):
            Monitor(self.store).deliver_outbox()
        self.assertEqual(self.store.incidents()[0]["deliveries"][0]["status"],"pending")

    def test_failed_delivery_retries_then_exhausts(self):
        self.store.ingest(self.features)
        with patch.dict(os.environ,{"OILWATCH_NOTIFICATION_URL":"http://127.0.0.1:1"}),patch("monitoring.service.urllib.request.build_opener") as opener:
            opener.return_value.open.side_effect=OSError("simulated receiver failure")
            monitor=Monitor(self.store)
            monitor.deliver_outbox()
            self.assertEqual(self.store.incidents()[0]["deliveries"][0]["status"],"retry")
            with self.store.db() as db:
                db.execute("UPDATE outbox SET attempts=4,next_attempt=?",((NOW-timedelta(minutes=1)).isoformat(),))
            monitor.deliver_outbox()
            delivery=self.store.incidents()[0]["deliveries"][0]
            self.assertEqual(delivery["status"],"failed")
            self.assertEqual(delivery["attempts"],5)

    def test_external_delivery_not_silently_enabled(self):
        with patch.dict(os.environ,{"OILWATCH_NOTIFICATION_URL":"https://example.com/notify"}):
            with self.assertRaises(ValueError): Monitor(self.store).deliver_outbox()


class HttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec=importlib.util.spec_from_file_location("test_dashboard",ROOT/"dashboard/server.py")
        cls.module=importlib.util.module_from_spec(spec);spec.loader.exec_module(cls.module)
        cls.folder=tempfile.TemporaryDirectory(dir=ROOT / "tmp")
        cls.module._monitor_instance=Monitor(Store(Path(cls.folder.name)/"http.sqlite3"))
        cls.module._ensure_gee_online=lambda: False
        cls.module.DATA_DIR=Path(cls.folder.name)
        cls.module._TILE_MANIFEST=Path(cls.folder.name)/"manifest.json"
        cls.server=http.server.ThreadingHTTPServer(("127.0.0.1",0),cls.module.DashboardHandler)
        cls.thread=threading.Thread(target=cls.server.serve_forever,daemon=True);cls.thread.start()
        cls.url=f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown();cls.server.server_close();cls.thread.join();cls.folder.cleanup()

    def test_archive_csv_quality_never_counts_blank_rows_as_fires(self):
        with tempfile.TemporaryDirectory(dir=ROOT/"tmp") as folder:
            path=Path(folder)/"active_fires.csv"
            path.write_text("\n")
            self.assertEqual(self.module.DashboardHandler._dataset_quality(path)["status"],"unusable")
            path.write_text("latitude,longitude\n,\n")
            self.assertEqual(self.module.DashboardHandler._dataset_quality(path)["valid_observations"],0)
            path.write_text("latitude,longitude\n5,7\n95,7\n")
            result=self.module.DashboardHandler._dataset_quality(path)
            self.assertEqual(result["valid_observations"],1)
            self.assertEqual(result["invalid_rows"],1)

    def test_missing_report_not_mock(self):
        with urllib.request.urlopen(self.url+"/api/latest") as response:
            data=json.load(response)
        self.assertEqual(data["_source"],"unavailable")
        self.assertIsNone(data["timestamp"])
        self.assertEqual(data["sites"],[])

    def test_read_requires_configured_auth(self):
        with patch.dict(os.environ,{"OILWATCH_OPERATOR_TOKEN":"test-operator","OILWATCH_VIEWER_TOKEN":"test-viewer"}):
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(self.url+"/api/observations")
            self.assertEqual(caught.exception.code,401)
            req=urllib.request.Request(self.url+"/api/observations",headers={"Authorization":"Bearer test-viewer"})
            with urllib.request.urlopen(req) as response:self.assertEqual(response.status,200)

    def test_stale_report_cannot_present_normal_status(self):
        report=Path(self.folder.name)/"latest.json"
        report.write_text(json.dumps({"timestamp":(NOW-timedelta(days=3)).isoformat(),"sites":[{"name":"Old site","status":"normal","alerts":["old alert"]}],"summary":{"normal":1}}))
        try:
            with urllib.request.urlopen(self.url+"/api/latest") as response:data=json.load(response)
            self.assertEqual(data["data_quality"]["status"],"stale")
            self.assertEqual(data["sites"][0]["status"],"insufficient_data")
            self.assertEqual(data["sites"][0]["alerts"],[])
        finally:
            report.unlink()

    def test_viewer_cannot_acknowledge(self):
        with patch.dict(os.environ,{"OILWATCH_OPERATOR_TOKEN":"test-operator","OILWATCH_VIEWER_TOKEN":"test-viewer"}):
            req=urllib.request.Request(self.url+"/api/incidents/example/actions",data=b'{}',headers={"Authorization":"Bearer test-viewer"})
            with self.assertRaises(urllib.error.HTTPError) as caught:urllib.request.urlopen(req)
            self.assertEqual(caught.exception.code,401)

    def test_cross_origin_not_wildcard(self):
        req=urllib.request.Request(self.url+"/api/observations",headers={"Origin":"https://untrusted.example"})
        with self.assertRaises(urllib.error.HTTPError) as caught:urllib.request.urlopen(req)
        self.assertEqual(caught.exception.code,403)
        self.assertIsNone(caught.exception.headers.get("Access-Control-Allow-Origin"))

    def test_private_data_cannot_be_served(self):
        with self.assertRaises(urllib.error.HTTPError): urllib.request.urlopen(self.url+"/../data/private/field_evidence.json")

    def test_http_incident_lifecycle(self):
        features,_=normalize_observations([observation()],NOW)
        self.module._monitor_instance.store.ingest(screen(features,ASSETS,CORRIDORS))
        incident_id=self.module._monitor_instance.store.incidents()[0]["id"]
        endpoint=self.url+"/api/incidents/"+incident_id+"/actions"
        with patch.dict(os.environ,{"OILWATCH_OPERATOR_TOKEN":"test-operator"}):
            req=urllib.request.Request(endpoint,data=json.dumps({"action":"acknowledge","owner":"test"}).encode(),headers={"Content-Type":"application/json","Authorization":"Bearer test-operator"})
            with urllib.request.urlopen(req) as response:data=json.load(response)
            self.assertEqual(data["incident"]["status"],"acknowledged")

    def test_observation_archive_gzip_and_conditional_poll(self):
        self.module._monitor_instance.store.set_state("viirs_snapshot",{
            "type":"FeatureCollection","features":[observation() for _ in range(100)],"fetched_at":NOW.isoformat()})
        request=urllib.request.Request(self.url+"/api/observations",headers={"Accept-Encoding":"gzip"})
        with urllib.request.urlopen(request) as response:
            body=response.read();etag=response.headers.get("ETag")
            self.assertEqual(response.headers.get("Content-Encoding"),"gzip")
            self.assertEqual(len(json.loads(gzip.decompress(body))["features"]),100)
        request=urllib.request.Request(self.url+"/api/observations",headers={"If-None-Match":etag})
        with self.assertRaises(urllib.error.HTTPError) as caught:urllib.request.urlopen(request)
        self.assertEqual(caught.exception.code,304)
        caught.exception.close()

    def test_retryable_tile_failure_then_valid_cache(self):
        from PIL import Image
        png=io.BytesIO();Image.new("RGBA",(256,256),(40,80,60,255)).save(png,format="PNG")
        with tempfile.TemporaryDirectory(dir=ROOT/"tmp") as directory,patch.object(self.module,"GEE_TILE_CACHE_DIR",Path(directory)),patch.object(self.module,"_get_tile_urls",return_value={"raw_satellite_url":"https://tile.example/{z}/{x}/{y}","fallback":False}),patch.object(self.module,"_fetch_upstream_tile",side_effect=[None,png.getvalue()]) as upstream:
            url=self.url+"/api/gee/tiles/satellite/8/133/124.png"
            with self.assertRaises(urllib.error.HTTPError) as caught:urllib.request.urlopen(url)
            self.assertEqual(caught.exception.code,503)
            self.assertEqual(caught.exception.headers.get("Cache-Control"),"no-store")
            caught.exception.close()
            with urllib.request.urlopen(url) as response:
                self.assertEqual(response.headers.get("X-Tile-Cache"),"MISS")
                self.assertTrue(self.module.DashboardHandler._valid_png(response.read()))
            with urllib.request.urlopen(url) as response:
                self.assertEqual(response.headers.get("X-Tile-Cache"),"HIT")
            self.assertEqual(upstream.call_count,2)

    def test_earth_engine_jpeg_is_accepted_as_png(self):
        from PIL import Image
        image=io.BytesIO();Image.new("RGB",(256,256),(20,60,80)).save(image,format="JPEG")
        handler=self.module.DashboardHandler
        result=handler._normalize_tile_png(image.getvalue())
        self.assertTrue(handler._valid_png(result))
        with Image.open(io.BytesIO(result)) as decoded:
            self.assertEqual(decoded.size,(256,256))
        self.assertIsNone(handler._normalize_tile_png(b"upstream error page"))

    def test_map_generation_is_single_flight(self):
        from concurrent.futures import ThreadPoolExecutor
        import time
        def generate():
            time.sleep(.03)
            return {"satellite_url":"/api/gee/tiles/satellite/{z}/{x}/{y}.png","metadata":{}}
        with patch.object(self.module,"_tile_cache",{"satellite_url":None,"generated_at":0}),patch.object(self.module,"GEE_AVAILABLE",True),patch.object(self.module,"_generate_tile_urls",side_effect=generate) as generator:
            with ThreadPoolExecutor(max_workers=6) as pool:
                results=list(pool.map(lambda _:self.module._get_tile_urls(),range(6)))
            self.assertEqual(generator.call_count,1)
            self.assertTrue(all("?v=" in result["satellite_url"] for result in results))

    def test_cached_preview_never_uses_network_or_native_cache(self):
        from PIL import Image
        with tempfile.TemporaryDirectory(dir=ROOT/"tmp") as directory,patch.object(self.module,"GEE_TILE_CACHE_DIR",Path(directory)),patch.object(self.module,"_fetch_upstream_tile") as fetch:
            version=NOW.strftime("%Y%m%d")+"-"+self.module._TILE_POLICY
            path=Path(directory)/version/"ndvi"/"8"/"133"/"124.png"
            path.parent.mkdir(parents=True);Image.new("RGBA",(256,256),(0,200,0,255)).save(path)
            with urllib.request.urlopen(self.url+"/api/gee/preview/ndvi/9/267/248.png") as response:
                self.assertEqual(response.headers["X-Tile-Quality"],"coarse_preview")
                self.assertEqual(response.headers["X-Preview-Source-Zoom"],"8")
                self.assertTrue(self.module.DashboardHandler._valid_png(response.read()))
            with urllib.request.urlopen(self.url+"/api/gee/preview/thermal/9/267/248.png") as response:self.assertEqual(response.status,204)
            fetch.assert_not_called()
            self.assertFalse((Path(directory)/version/"ndvi"/"9").exists())

    def test_processing_map_is_per_layer_and_shared_processing_region(self):
        with patch.object(self.module,"_regional_maps",{}),patch.object(self.module,"_generate_tile_urls",return_value={"raw_ndvi_url":"ndvi-map"}) as generate:
            self.assertEqual(self.module._regional_tile_template("ndvi",12,2128,1993),"ndvi-map")
            self.assertEqual(self.module._regional_tile_template("ndvi",12,2129,1993),"ndvi-map")
            self.assertEqual(generate.call_count,1)
            self.assertEqual(generate.call_args.kwargs["requested_layer"],"ndvi")
            bounds=generate.call_args.kwargs["region_bounds"]
            self.assertLess(bounds[2]-bounds[0],3)

    def test_persisted_manifest_is_versioned_and_expires(self):
        import time
        with tempfile.TemporaryDirectory(dir=ROOT/"tmp") as directory,patch.object(self.module,"_TILE_MANIFEST",Path(directory)/"manifest.json"):
            now=time.time()
            manifest={"satellite_url":"/api/gee/tiles/satellite/{z}/{x}/{y}.png","generated_at":now,
                "metadata":{"tile_version":NOW.strftime("%Y%m%d")+"-"+self.module._TILE_POLICY}}
            self.module._TILE_MANIFEST.write_text(json.dumps(manifest))
            self.assertEqual(self.module._restore_tile_manifest(now),manifest)
            self.assertIsNone(self.module._restore_tile_manifest(now+7200))
            manifest["metadata"]["tile_version"]="old-policy"
            self.module._TILE_MANIFEST.write_text(json.dumps(manifest))
            self.assertIsNone(self.module._restore_tile_manifest(now))

    def test_transparent_placeholder_is_valid_png(self):
        self.assertTrue(self.module.DashboardHandler._valid_png(self.module._TRANSPARENT_PNG))


if __name__ == "__main__":
    unittest.main()
