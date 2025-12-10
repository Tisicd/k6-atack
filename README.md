## k6 Internal Stress Test contra ALB en AWS

Proyecto listo para ejecutar un **ataque de stress test** desde dentro de tu propia infraestructura (EC2 en un Auto Scaling Group) contra un **Application Load Balancer (ALB)** usando `k6` en Docker.

Estructura:

- **docker/**: `Dockerfile.k6` para construir la imagen de k6.
- **k6/**: `load-test.js` con el escenario de stress extremo.
- **README.md**: esta guía E2E.

---

### Arquitectura general

- **ALB** frente a uno o varios **Auto Scaling Groups (ASG)** con instancias EC2 que sirven tu aplicación.
- Una **EC2 “enemiga” interna** (puede estar en el mismo ASG u otro ASG/tooling) lanza el contenedor `k6`.
- El contenedor genera un **stress test agresivo** contra el DNS del ALB usando tráfico interno de la VPC (baja latencia, alto throughput).
- **CloudWatch Alarms** monitoriza métricas del ALB (ej. `TargetResponseTime`, `HTTPCode_ELB_5XX_Count`) y dispara una **política de scaling-out** del ASG.

Riesgos técnicos (alto nivel):

- **Sobrecarga real** de tu entorno: puedes provocar latencias altas, errores 5xx y reinicios de instancias.
- **Costes de escalado**: incremento de instancias por scaling-out agresivo.
- **Throttling / rate limiting**: servicios downstream (DB, APIs de terceros) pueden comportarse de forma no deseada.

Sección dedicada al final: **“How to break your ALB responsibly”**.

---

### 1. Script de stress test k6: `k6/load-test.js`

El script usa el módulo `http` de k6, métricas personalizadas y thresholds estrictos para simular condiciones caóticas.

Escenario principal (`ramping-vus`) con:

```js
stages: [
  { duration: '30s', target: 1000 },
  { duration: '1m', target: 5000 },
  { duration: '2m', target: 10000 },
  { duration: '30s', target: 0 },
]
```

- **Variable de entorno requerida**: `TARGET_URL` (DNS del ALB, ej. `http://my-alb-123456.region.elb.amazonaws.com`).
- **Métricas clave**:
  - **Latencia**: `http_req_duration` + métrica custom `http_req_duration_ms`.
  - **Throughput**: `http_reqs` + métrica custom `http_reqs_total`.
  - **Errores HTTP**: `http_req_failed` + métrica custom `http_errors`.
- **Thresholds estrictos**, por ejemplo:
  - `http_req_duration: p(95)<800, p(99)<1500`
  - `http_req_failed: rate<0.05`
  - `http_errors: rate<0.10`

> El código está ya listo en `k6/load-test.js` y se ejecuta automáticamente al lanzar el contenedor.

---

### 2. Dockerfile optimizado para k6: `docker/Dockerfile.k6`

Características:

- **Base**: `alpine:3.20` (imagen ligera).
- **Instalación oficial de k6** desde release binaria.
- Copia el script `load-test.js` a `/scripts/`.
- Expone `TARGET_URL` como variable de entorno.
- Comando por defecto:

```bash
k6 run /scripts/load-test.js
```

Contenido (referencia):

```dockerfile
FROM alpine:3.20

# Install curl and bash (useful for debugging) and k6
RUN apk add --no-cache ca-certificates curl bash \
    && curl -sSL https://github.com/grafana/k6/releases/download/v0.52.0/k6-v0.52.0-linux-amd64.tar.gz \
    | tar -xz -C /tmp \
    && mv /tmp/k6-v0.52.0-linux-amd64/k6 /usr/bin/k6 \
    && rm -rf /tmp/k6-v0.52.0-linux-amd64

WORKDIR /scripts

# Environment variable for target URL (ALB DNS)
ENV TARGET_URL=""

# Copy k6 script
COPY ./k6/load-test.js /scripts/load-test.js

CMD ["k6", "run", "/scripts/load-test.js"]
```

---

### 3. Preparar ECR: crear repositorio y hacer login

#### 3.1. Crear repositorio en Amazon ECR

1. Entra a la **AWS Console**.
2. Ve a **Elastic Container Registry (ECR)**.
3. Selecciona **Private** y pulsa **Create repository**.
4. Nombre del repositorio (ejemplo): `stress-k6`.
5. Opciones por defecto (puedes habilitar escaneo de imágenes si quieres).
6. Haz clic en **Create repository**.

Anota:

- **URI del repositorio** (ejemplo):  
  `123456789012.dkr.ecr.us-east-1.amazonaws.com/stress-k6`

#### 3.2. Login a ECR desde tu máquina local

Asegúrate de tener:

- **AWS CLI v2** instalado y configurado (`aws configure`).
- **Docker** instalado y corriendo.

Ejecuta (sustituye la región por la tuya, ej. `us-east-1`):

```bash
aws ecr get-login-password --region us-east-1 \
  | docker login \
    --username AWS \
    --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.com
```

Si ves `Login Succeeded`, ya puedes hacer push.

---

### 4. Build, tag y push de la imagen Docker a ECR

Situado en la raíz del repo (donde está este `README.md`), ejecuta:

```bash
docker build -f docker/Dockerfile.k6 -t stress-k6:latest .
```

Luego etiqueta la imagen con el URI de ECR:

```bash
docker tag stress-k6:latest 123456789012.dkr.ecr.us-east-1.amazonaws.com/stress-k6:latest
```

Haz push a ECR:

```bash
docker push 123456789012.dkr.ecr.us-east-1.amazonaws.com/stress-k6:latest
```

Confirma en la consola de ECR que ves el tag `latest` en el repositorio `stress-k6`.

---

### 5. Ejecutar el contenedor desde una EC2 interna (ASG)

Suposiciones:

- Tienes un **Auto Scaling Group (ASG)** detrás de un **ALB**.
- Las instancias EC2 tienen **acceso a ECR** (normalmente mediante rol IAM asociado a la instancia).
- Tienes el **DNS del ALB** (ejemplo: `http://my-alb-123456.us-east-1.elb.amazonaws.com`).

#### 5.1. SSH a la instancia EC2 del ASG

1. En la consola de **EC2**, identifica una instancia que pertenezca al ASG objetivo.
2. Verifica que tenga un **Security Group** que permita SSH (puede que solo desde tu IP o desde un bastion host).
3. Conecta vía SSH (ejemplo con clave `.pem`):

```bash
ssh -i my-key.pem ec2-user@X.X.X.X
```

> En Amazon Linux 2, el usuario suele ser `ec2-user`. En Ubuntu, suele ser `ubuntu`.

#### 5.2. Instalar Docker (si no existe)

En Amazon Linux 2:

```bash
sudo yum update -y
sudo amazon-linux-extras install docker -y
sudo service docker start
sudo usermod -aG docker ec2-user
```

Haz logout y login de nuevo para aplicar el grupo `docker` (o usa `sudo docker` mientras tanto).

En Ubuntu (ejemplo rápido):

```bash
sudo apt-get update
sudo apt-get install -y docker.io
sudo systemctl enable docker
sudo systemctl start docker
sudo usermod -aG docker ubuntu
```

#### 5.3. Login a ECR desde la EC2

Asegúrate de que la instancia tiene rol IAM o credenciales válidas con permisos `ecr:*` necesarios.

```bash
aws ecr get-login-password --region us-east-1 \
  | docker login \
    --username AWS \
    --password-stdin 123456789012.dkr.ecr.us-east-1.amazonaws.com
```

#### 5.4. Descargar y ejecutar el contenedor contra tu ALB

Pull de la imagen:

```bash
docker pull 123456789012.dkr.ecr.us-east-1.amazonaws.com/stress-k6:latest
```

Ejecutar el stress test (reemplaza la URL del ALB):

```bash
docker run --rm \
  -e TARGET_URL="http://mi-alb.com" \
  123456789012.dkr.ecr.us-east-1.amazonaws.com/stress-k6:latest
```

O usando el nombre local sugerido en el enunciado:

```bash
docker run --rm \
  -e TARGET_URL="http://mi-alb.com" \
  stress-k6:latest
```

> El script lanzará un patrón de **ramp-up rápido**, **pico alto (~10k VUs)** y **ramp-down lento**, registrando métricas de latencia y errores.

#### 5.5. Monitorear sobrecarga y reinicios del ASG

Desde la consola de AWS:

- **EC2 > Target Groups**:
  - Observa la salud de los targets (instancias) detrás del ALB.
- **EC2 > Auto Scaling Groups**:
  - Monitorea la métrica `GroupDesiredCapacity`, `GroupInServiceInstances`, `GroupPendingInstances`.
  - Verifica si se disparan nuevas instancias (scaling-out).
- **CloudWatch > Logs / Metrics**:
  - Observa el incremento de `TargetResponseTime`, errores 5xx, etc.

---

### 6. Configurar una alarma agresiva en CloudWatch para scaling-out

#### 6.1. Elegir la métrica

Para un ALB (Application Load Balancer) típico, las métricas de interés son:

- **`TargetResponseTime`** (namespace: `AWS/ApplicationELB`).
- **`HTTPCode_ELB_5XX_Count`** (errores 5xx generados por el propio ELB).

Puedes usar una o ambas:

- **Estrategia 1 (latencia)**: si `TargetResponseTime` p99 > *X* segundos.
- **Estrategia 2 (errores)**: si `HTTPCode_ELB_5XX_Count` > *N* en ventana corta.

#### 6.2. Crear la alarma desde la consola

1. Ve a **CloudWatch > Alarms > All alarms**.
2. Haz clic en **Create alarm**.
3. En **Select metric**:
   - Ve a `AWS/ApplicationELB`.
   - Elige **Per-Application Load Balancer metrics**.
   - Selecciona tu ALB y la métrica **`TargetResponseTime`**.
4. Haz clic en **Select metric**.
5. Configura los detalles de la alarma:
   - **Statistic**: p99 o p95 (percentil alto).
   - **Period**: 60 seconds (agresivo).
   - **Threshold type**: Static.
   - **Whenever `TargetResponseTime` is...**:
     - `Greater` que, por ejemplo, `1` (1 segundo p99 es muy agresivo para muchos servicios).
6. Haz clic en **Next**.
7. En **Notification**, puedes:
   - Omitir la notificación o añadir un **SNS topic** (email/Slack, etc.).
8. Haz clic en **Next**.
9. En **Name and description**:
   - Nombre ejemplo: `alb-latency-high-scale-out`.
   - Descripción: `Scale out aggressively when ALB p99 latency > 1s`.
10. Haz clic en **Next**, luego en **Create alarm**.

#### 6.3. Vincular la alarma a una política de scaling-out del ASG

1. Ve a **EC2 > Auto Scaling Groups**.
2. Selecciona el ASG que está detrás del ALB.
3. Ve a la pestaña **Automatic scaling**.
4. Haz clic en **Add policy** > **Step scaling policy** o **Simple scaling** (ejemplo con simple):
   - **Policy type**: Simple scaling.
   - **Policy name**: `scale-out-on-alb-latency`.
   - **Take the action**: `Add` `2` instances (o el valor que quieras).
   - **Cooldown**: 60–120 segundos (según agresividad deseada).
5. En **CloudWatch alarm**, selecciona la alarma que creaste (`alb-latency-high-scale-out`).
6. Guarda la política.

A partir de este momento:

- Cuando la alarma se dispare (p99 `TargetResponseTime > 1s`), se ejecutará la acción de **incrementar DesiredCapacity** del ASG.

---

### 7. Documentación estilo sprint-ready

#### 7.1. Arquitectura (resumen rápido)

- **Cliente de carga**: contenedor `k6` ejecutado en EC2 interna.
- **Balanceo**: ALB recibiendo tráfico HTTP/HTTPS.
- **Backend**: ASG de EC2 (o varios) que sirven la aplicación.
- **Observabilidad**: CloudWatch (métricas de ALB, ASG, instancias) + logs de aplicación.

#### 7.2. Riesgos técnicos

- **Riesgo de cascada**: saturar ALB/ASG puede propagar fallos a DB, colas, servicios externos.
- **Costes AWS**: ASG puede escalar a muchos nodos si el threshold es agresivo y el test se mantiene.
- **Contención de recursos internos**: al hacer el ataque “desde dentro” consumes tanto red interna como CPU/IO de la EC2 atacante.
- **Límites de servicio**: puedes chocar con **Service Quotas** (máx. instancias por región, max targets por ALB, etc.).

#### 7.3. Tech debt potencial

- No tener un **mecanismo de cleanup** del ASG tras la prueba (quedarse con DesiredCapacity alto).
- Falta de **configuración como código** (CloudFormation/Terraform) para replicar este setup.
- No consolidar los scripts y configuraciones en un pipeline CI/CD formal.

#### 7.4. Buenas prácticas operativas

- Ejecutar estos tests **solo en entornos controlados** (staging / pre-prod) que imiten producción.
-.coordinarse con tu equipo de **SRE/DevOps** para definir ventanas de prueba.
- Establecer **límites de seguridad**: máximos de DesiredCapacity, budgets de costes, alarmas adicionales.
- Documentar **un playbook de rollback** (bajar DesiredCapacity, desactivar alarmas, destruir la EC2 atacante si es puntual).

---

### 8. How to break your ALB responsibly

- **Empieza pequeño**: no arranques directamente con 10k VUs. Prueba primero con 500, 1000, etc., ajustando stages.
- **Monitorea todo**: ALB, ASG, RDS, Redis, colas, servicios de terceros; entiende la cadena de dependencia.
- **Comunica la prueba**: avisa al equipo de soporte y negocio para evitar que confundan la prueba con un incidente real.
- **Define condiciones de abortar**: por ejemplo, si error rate > 20% en 2 minutos, parar el test inmediatamente.
- **Después del test**:
  - Revisa logs y métricas para identificar cuellos de botella.
  - Ajusta timeouts, retry policies, circuit breakers y configuración del ASG (min/max capacity).
  - Haz un **post-mortem ligero** de la prueba para capturar hallazgos y acciones.

Si sigues esta guía de extremo a extremo, tendrás un entorno **reproducible en AWS** para simular ataques internos controlados a tu ALB usando k6 y Docker, con escalado automático basado en métricas de CloudWatch.






