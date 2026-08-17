const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'exports', 'nigeria_pipeline_network_reference.kml');
const sources = [
  { file: 'dashboard/data/active_pipelines_2026.geojson', folder: 'Confirmed active pipelines', className: 'confirmed' },
  { file: 'dashboard/data/nigeria_infrastructure.geojson', folder: 'Public-reference pipeline corridors', className: 'reference' },
  { file: 'dashboard/data/nigeria_pipelines.json', folder: 'Schematic named pipelines', className: 'schematic' },
];

const escapeXml = value => String(value ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;').replaceAll("'", '&apos;');

const coordinates = coords => coords.map(([lon, lat, altitude]) => `${lon},${lat},${altitude ?? 0}`).join(' ');

function geometryToKml(geometry) {
  if (!geometry) return '';
  if (geometry.type === 'LineString') {
    return `<LineString><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><coordinates>${coordinates(geometry.coordinates)}</coordinates></LineString>`;
  }
  if (geometry.type === 'MultiLineString') {
    return `<MultiGeometry>${geometry.coordinates.map(line => geometryToKml({ type: 'LineString', coordinates: line })).join('')}</MultiGeometry>`;
  }
  if (geometry.type === 'GeometryCollection') {
    const lines = (geometry.geometries || []).filter(item => item.type === 'LineString' || item.type === 'MultiLineString');
    return lines.length ? `<MultiGeometry>${lines.map(geometryToKml).join('')}</MultiGeometry>` : '';
  }
  return '';
}

function description(properties, folder) {
  const fields = Object.entries(properties || {})
    .filter(([, value]) => value !== null && value !== undefined && typeof value !== 'object')
    .map(([key, value]) => `<tr><th align="left">${escapeXml(key.replaceAll('_', ' '))}</th><td>${escapeXml(value)}</td></tr>`)
    .join('');
  return `<![CDATA[<p><strong>Dataset class:</strong> ${folder}</p><table>${fields}</table><p><strong>Use limitation:</strong> Public monitoring/cartographic reference only. Not surveyed right-of-way geometry; do not use for engineering, excavation, navigation, emergency response, land access, or regulatory decisions.</p>]]>`;
}

function placemark(feature, source) {
  const geometry = geometryToKml(feature.geometry);
  if (!geometry) return '';
  const properties = feature.properties || {};
  const name = properties.name || properties.project_name || properties.short_name || 'Pipeline corridor';
  const extended = Object.entries(properties)
    .filter(([, value]) => value !== null && value !== undefined && typeof value !== 'object')
    .map(([key, value]) => `<Data name="${escapeXml(key)}"><value>${escapeXml(value)}</value></Data>`)
    .join('');
  return `<Placemark><name>${escapeXml(name)}</name><styleUrl>#${source.className}</styleUrl><description>${description(properties, source.folder)}</description><ExtendedData><Data name="dataset_class"><value>${escapeXml(source.folder)}</value></Data>${extended}</ExtendedData>${geometry}</Placemark>`;
}

const folders = sources.map(source => {
  const collection = JSON.parse(fs.readFileSync(path.join(root, source.file), 'utf8'));
  const placemarks = (collection.features || []).map(feature => placemark(feature, source)).filter(Boolean);
  return { ...source, placemarks };
});

const kml = `<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2">
<Document>
  <name>Nigeria Pipeline Network — Public Reference</name>
  <description>Combined pipeline export from the NG Energy Map. Contains confirmed-active, public-reference, and schematic datasets in separate folders. Geometry is not survey grade.</description>
  <Style id="confirmed"><LineStyle><color>ff19d36b</color><width>5</width></LineStyle></Style>
  <Style id="reference"><LineStyle><color>ffffa43a</color><width>3</width></LineStyle></Style>
  <Style id="schematic"><LineStyle><color>ffb35cff</color><width>3</width></LineStyle></Style>
  ${folders.map(folder => `<Folder><name>${escapeXml(folder.folder)}</name>${folder.placemarks.join('')}</Folder>`).join('\n  ')}
</Document>
</kml>`;

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, kml, 'utf8');
console.log(JSON.stringify({ output, folders: folders.map(folder => ({ name: folder.folder, placemarks: folder.placemarks.length })), total: folders.reduce((sum, folder) => sum + folder.placemarks.length, 0) }, null, 2));
