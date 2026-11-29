pipeline {
  agent none
  options {
    // Recreate of bf42-stats takes the only API replica down. Two builds
    // restarting at once flip ReplicaSets and page Seq with connection refused.
    disableConcurrentBuilds()
  }
  parameters {
    booleanParam(name: 'BUILD_ALL', defaultValue: false, description: 'Build and deploy all services, ignoring changeset detection')
  }
  environment {
    // The BF1942 netcode room server is built and written but not deployed:
    // nothing is applied until the owner flips the switch (repo convention —
    // the play site was held the same way), and the ingress ConfigMap is a
    // manual step that no Jenkins stage performs. Set this to 'true' once
    // the room server exists and the owner wants it in the cluster. Unlike
    // the play stage, this pod is NOT gated on the node budget — the
    // owner's constraint decision in features/netcode-play-multiplayer
    // says so explicitly.
    NETCODE_ENABLED = 'false'
  }
  triggers {
    githubPush()
    pollSCM('H/5 * * * *')
  }
  stages {
    stage('Detect Changes') {
      agent {
        kubernetes {
          cloud 'Local k8s'
          yamlFile 'deploy/pod.yaml'
          nodeSelector 'kubernetes.io/hostname=bethany'
        }
      }
      steps {
        script {
          checkout scm
          
          def changedFiles = []
          def purgeRejectedOrtonaShort = false
          for (int i = 0; i < currentBuild.changeSets.size(); i++) {
              def entries = currentBuild.changeSets[i].items
              for (int j = 0; j < entries.length; j++) {
                  def entry = entries[j]
                  changedFiles.addAll(entry.affectedPaths)
                  if (entry.msg == 'Remove the rejected Ortona Unreal short') {
                      purgeRejectedOrtonaShort = true
                  }
              }
          }
          env.PURGE_REJECTED_ORTONA_SHORT = purgeRejectedOrtonaShort ? 'true' : 'false'

          // Do not diff against GIT_PREVIOUS_SUCCESSFUL_COMMIT. A timed-out
          // Recreate leaves that pointer stale, so pollSCM would rebuild api/
          // every 5 minutes and bounce the live replica.
          if (!changedFiles && params.BUILD_ALL) {
              echo "BUILD_ALL set with empty changeSets; deploying all services."
          } else if (!changedFiles) {
              echo "No SCM changeSets and BUILD_ALL is false; skipping builds."
          } else {
              echo "Detected changed files: ${changedFiles.unique().join(', ')}"
          }

          if (params.BUILD_ALL) {
              env.API_CHANGED = 'true'
              env.UI_CHANGED = 'true'
              env.NOTIFICATIONS_CHANGED = 'true'
              env.MESH_CHANGED = 'true'
              env.NETCODE_CHANGED = 'true'
              env.DOGFIGHTS_CHANGED = 'true'
          } else {
              env.API_CHANGED = changedFiles.any { it.startsWith('api/') } ? 'true' : 'false'
              env.UI_CHANGED = changedFiles.any { it.startsWith('ui/') } ? 'true' : 'false'
              env.NOTIFICATIONS_CHANGED = changedFiles.any { it.startsWith('notifications/') } ? 'true' : 'false'
              env.MESH_CHANGED = changedFiles.any {
                  it.startsWith('mesh/') || it.startsWith('tools/bf1942-models/viewer/')
              } ? 'true' : 'false'
              // The netcode image ships the room server plus the whole
              // viewer tree, so a viewer change that rebuilds the mesh
              // image must rebuild this one too.
              env.NETCODE_CHANGED = changedFiles.any {
                  it.startsWith('netcode/') || it.startsWith('tools/bf1942-models/server/') || it.startsWith('tools/bf1942-models/viewer/')
              } ? 'true' : 'false'
              // The dogfight refresh job runs the viewer's detector, so it
              // rebuilds with every viewer change, like the mesh image.
              env.DOGFIGHTS_CHANGED = changedFiles.any {
                  it.startsWith('dogfights/') || it.startsWith('tools/bf1942-models/viewer/') ||
                  it.startsWith('tools/bf1942-models/sim/') || it == 'tools/bf1942-models/extract_dogfights.mjs' ||
                  it == 'tools/bf1942-models/extract_tank_fights.mjs'
              } ? 'true' : 'false'
          }

          echo "API_CHANGED=${env.API_CHANGED}, UI_CHANGED=${env.UI_CHANGED}, NOTIFICATIONS_CHANGED=${env.NOTIFICATIONS_CHANGED}, MESH_CHANGED=${env.MESH_CHANGED}, NETCODE_CHANGED=${env.NETCODE_CHANGED}, DOGFIGHTS_CHANGED=${env.DOGFIGHTS_CHANGED}"
        }
      }
    }
    stage('Build and Deploy') {
      parallel {
        stage('API Pipeline') {
          when { anyOf { expression { env.API_CHANGED == 'true' }; expression { params.BUILD_ALL } } }
          stages {
            stage('Build API Docker Image') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('dind') {
                  // The ImageSharp licence (a Secret text credential) goes to the build as a
                  // BuildKit secret: used while compiling, never stored in the image.
                  withCredentials([
                    usernamePassword(credentialsId: 'jenkins-bf1942-stats-dockerhub-pat', usernameVariable: 'DOCKER_USERNAME', passwordVariable: 'DOCKER_PASSWORD'),
                    string(credentialsId: 'bfstats-sixlabors-license', variable: 'SIXLABORS_LICENSE_KEY')
                  ]) {
                    sh '''
                      # Login to Docker Hub
                      echo "$DOCKER_PASSWORD" | docker login -u "$DOCKER_USERNAME" --password-stdin

                      # Setup Docker buildx for cross-platform builds with DinD optimizations
                      docker buildx create --name multiarch-builder --driver docker-container --use || true
                      docker buildx use multiarch-builder

                      # Build and push ARM64 image for API (cross-compiled natively on amd64)
                      DOCKER_BUILDKIT=1 docker buildx build -f deploy/Dockerfile . \
                        --platform linux/arm64 \
                        --secret id=sixlabors_lic,env=SIXLABORS_LICENSE_KEY \
                        --build-arg PROJECT_PATH=api \
                        --build-arg PROJECT_NAME=api \
                        --build-arg WITH_FFMPEG=1 \
                        --build-arg BUILDKIT_PROGRESS=plain \
                        --push \
                        -t anskia/bfstats-api:latest
                    '''
                  }
                }
              }
            }
            stage('Deploy API') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('kubectl') {
                  withCredentials([
                    file(credentialsId: 'bf42-stats-k3s-kubeconfig', variable: 'KUBECONFIG_FILE'),
                    string(credentialsId: 'bf42-stats-secrets-jwt-private-key', variable: 'JWT_PRIVATE_KEY'),
                    string(credentialsId: 'bf42-stats-secrets-refresh-token-secret', variable: 'REFRESH_TOKEN_SECRET'),
                    // The early access page's release Job reads the app's GitHub
                    // releases with these (deploy/app/sidecar-release-job.yaml).
                    string(credentialsId: 'bfstats-sidecar-release-repo', variable: 'SIDECAR_RELEASE_REPO'),
                    string(credentialsId: 'bfstats-sidecar-release-token', variable: 'SIDECAR_RELEASE_TOKEN')
                  ]) {
                    sh '''
                      set -euo pipefail
                      export KUBECONFIG="$KUBECONFIG_FILE"
                      TMPDIR=$(mktemp -d)
                      trap 'rm -rf "$TMPDIR"' EXIT
                      printf "%s" "$JWT_PRIVATE_KEY" > "$TMPDIR/jwt-private.pem"
                      kubectl -n bf42-stats create secret generic bf42-stats-secrets \
                        --from-file=jwt-private-key="$TMPDIR/jwt-private.pem" \
                        --from-literal=refresh-token-secret="$REFRESH_TOKEN_SECRET" \
                        --dry-run=client -o yaml | kubectl apply -f -
                      kubectl -n bf42-stats create secret generic sidecar-release \
                        --from-literal=repo="$SIDECAR_RELEASE_REPO" \
                        --from-literal=token="$SIDECAR_RELEASE_TOKEN" \
                        --dry-run=client -o yaml | kubectl apply -f -
                      # Recreate + imagePullPolicy Always can exceed 120s (Docker Hub
                      # pull + process start). A second restart during that window
                      # flips ReplicaSets. Wait out any in-flight rollout first.
                      kubectl -n bf42-stats rollout status deployment/bf42-stats --timeout=300s || true
                      kubectl -n bf42-stats rollout restart deployment/bf42-stats
                      kubectl -n bf42-stats rollout status deployment/bf42-stats --timeout=300s
                    '''
                  }
                }
              }
            }
          }
        }
        stage('Notifications Pipeline') {
          when { anyOf { expression { env.NOTIFICATIONS_CHANGED == 'true' }; expression { params.BUILD_ALL } } }
          stages {
            stage('Build Notifications Docker Image') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('dind') {
                  withCredentials([usernamePassword(credentialsId: 'jenkins-bf1942-stats-dockerhub-pat', usernameVariable: 'DOCKER_USERNAME', passwordVariable: 'DOCKER_PASSWORD')]) {
                    sh '''
                      # Login to Docker Hub
                      echo "$DOCKER_PASSWORD" | docker login -u "$DOCKER_USERNAME" --password-stdin

                      # Setup Docker buildx for cross-platform builds with DinD optimizations
                      docker buildx create --name multiarch-builder-notif --driver docker-container --use || true
                      docker buildx use multiarch-builder-notif

                      # Build and push ARM64 image for Notifications (cross-compiled natively on amd64)
                      DOCKER_BUILDKIT=1 docker buildx build -f deploy/Dockerfile . \
                        --platform linux/arm64 \
                        --build-arg PROJECT_PATH=notifications \
                        --build-arg PROJECT_NAME=notifications \
                        --build-arg BUILDKIT_PROGRESS=plain \
                        --push \
                        -t anskia/bfstats-notifications:latest
                    '''
                  }
                }
              }
            }
            stage('Deploy Notifications') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('kubectl') {
                  withCredentials([
                    file(credentialsId: 'bf42-stats-k3s-kubeconfig', variable: 'KUBECONFIG_FILE')
                  ]) {
                    sh '''
                      set -euo pipefail
                      export KUBECONFIG="$KUBECONFIG_FILE"
                      kubectl -n bf42-stats rollout restart deployment/bf42-notifications
                    '''
                  }
                }
              }
            }
          }
        }
        stage('UI Pipeline') {
          when { anyOf { expression { env.UI_CHANGED == 'true' }; expression { params.BUILD_ALL } } }
          stages {
            stage('Build UI Docker Image') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('dind') {
                  withCredentials([
                    usernamePassword(credentialsId: 'jenkins-bf1942-stats-dockerhub-pat', usernameVariable: 'DOCKER_USERNAME', passwordVariable: 'DOCKER_PASSWORD')
                  ]) {
                    sh '''
                      # Login to Docker Hub
                      echo "$DOCKER_PASSWORD" | docker login -u "$DOCKER_USERNAME" --password-stdin

                      # Setup Docker buildx for cross-platform builds with DinD optimizations
                      docker buildx create --name multiarch-builder-ui --driver docker-container --use || true
                      docker buildx use multiarch-builder-ui

                      # Build and push ARM64 image for UI
                      DOCKER_BUILDKIT=1 docker buildx build -f ui/Dockerfile ui/ \
                        --platform linux/arm64 \
                        --build-arg BUILDKIT_PROGRESS=plain \
                        --build-arg VITE_DISCORD_CLIENT_ID="1410567423119196251" \
                        --cache-from type=registry,ref=anskia/bfstats-ui:buildcache \
                        --cache-to type=registry,ref=anskia/bfstats-ui:buildcache,mode=max \
                        --push \
                        -t anskia/bfstats-ui:latest
                    '''
                  }
                }
              }
            }
            stage('Deploy UI') {
              options {
                skipDefaultCheckout(true)
              }
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('kubectl') {
                  withCredentials([
                    file(credentialsId: 'bf42-stats-k3s-kubeconfig', variable: 'KUBECONFIG_FILE'),
                    string(credentialsId: 'bfstats-cloudflare-api-token', variable: 'CF_API_TOKEN'),
                    string(credentialsId: 'bfstats-cloudflare-zone-id', variable: 'CF_ZONE_ID')
                  ]) {
                    sh '''
                      set -euo pipefail
                      export KUBECONFIG="$KUBECONFIG_FILE"
                      kubectl -n bfstats-ui rollout restart deployment/bfstats-ui
                      kubectl -n bfstats-ui rollout status deployment/bfstats-ui --timeout=120s

                      # Purged by host, not with purge_everything: the zone also carries
                      # mesh/play, whose assets are content-addressed and
                      # cached for a year, and wiping them on every UI deploy
                      # cold-started the whole viewer on one node.
                      echo "Purging Cloudflare cache for the UI hosts..."
                      if command -v curl >/dev/null 2>&1; then
                        curl -s -f -X POST "https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache" \
                          -H "Authorization: Bearer ${CF_API_TOKEN}" \
                          -H "Content-Type: application/json" \
                          --data '{"hosts":["bfstats.io","www.bfstats.io","staging.bfstats.io"]}'
                      else
                        wget -qO- \
                          --header="Authorization: Bearer ${CF_API_TOKEN}" \
                          --header="Content-Type: application/json" \
                          --post-data='{"hosts":["bfstats.io","www.bfstats.io","staging.bfstats.io"]}' \
                          "https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache"
                      fi
                      echo "Cloudflare cache purged successfully."

                      echo "Warming Cloudflare edge cache for critical landing page & API..."
                      if command -v curl >/dev/null 2>&1; then
                        HTML=$(curl -s https://bfstats.io/ || true)
                        if [ -n "$HTML" ]; then
                          ASSETS=$(echo "$HTML" | grep -oE '/assets/[^" >]+' | sort -u)
                          for asset in $ASSETS; do
                            curl -s -o /dev/null "https://bfstats.io${asset}" &
                          done
                        fi
                        curl -s -o /dev/null "https://bfstats.io/stats/liveservers/bf1942/servers" &
                        wait
                      else
                        HTML=$(wget -qO- https://bfstats.io/ || true)
                        if [ -n "$HTML" ]; then
                          ASSETS=$(echo "$HTML" | grep -oE '/assets/[^" >]+' | sort -u)
                          for asset in $ASSETS; do
                            wget -qO- "https://bfstats.io${asset}" >/dev/null 2>&1 &
                          done
                        fi
                        wget -qO- "https://bfstats.io/stats/liveservers/bf1942/servers" >/dev/null 2>&1 &
                        wait
                      fi
                      echo "Edge cache warming complete."
                    '''
                  }
                }
              }
            }
          }
        }
        stage('Mesh Pipeline') {
          when { anyOf { expression { env.MESH_CHANGED == 'true' }; expression { params.BUILD_ALL } } }
          stages {
            stage('Build Mesh Docker Image') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('dind') {
                  withCredentials([
                    usernamePassword(credentialsId: 'jenkins-bf1942-stats-dockerhub-pat', usernameVariable: 'DOCKER_USERNAME', passwordVariable: 'DOCKER_PASSWORD')
                  ]) {
                    sh '''
                      echo "$DOCKER_PASSWORD" | docker login -u "$DOCKER_USERNAME" --password-stdin

                      docker buildx create --name multiarch-builder-mesh --driver docker-container --use || true
                      docker buildx use multiarch-builder-mesh

                      DOCKER_BUILDKIT=1 docker buildx build -f mesh/Dockerfile . \
                        --platform linux/arm64 \
                        --build-arg BUILDKIT_PROGRESS=plain \
                        --cache-from type=registry,ref=anskia/bfstats-mesh:buildcache \
                        --cache-to type=registry,ref=anskia/bfstats-mesh:buildcache,mode=max \
                        --push \
                        -t anskia/bfstats-mesh:latest
                    '''
                  }
                }
              }
            }
            stage('Deploy Mesh') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('kubectl') {
                  withCredentials([
                    file(credentialsId: 'bf42-stats-k3s-kubeconfig', variable: 'KUBECONFIG_FILE'),
                    string(credentialsId: 'bfstats-cloudflare-api-token', variable: 'CF_API_TOKEN'),
                    string(credentialsId: 'bfstats-cloudflare-zone-id', variable: 'CF_ZONE_ID')
                  ]) {
                    sh '''
                      set -euo pipefail
                      export KUBECONFIG="$KUBECONFIG_FILE"
                      kubectl -n bf42-stats apply -f deploy/app/mesh-deployment.yaml
                      kubectl -n bf42-stats rollout restart deployment/bfstats-mesh
                      kubectl -n bf42-stats rollout status deployment/bfstats-mesh --timeout=120s

                      if [ "$PURGE_REJECTED_ORTONA_SHORT" = "true" ]; then
                        set +x
                        payload='{"files":[
                          "https://play.bfstats.io/stats/shorts/ze7n7f329e.mp4?v=196872544",
                          "https://play.bfstats.io/stats/shorts/ze7n7f329e.jpg?v=368211",
                          "https://play.bfstats.io/stats/shorts/ze7n7f329e.mp4",
                          "https://play.bfstats.io/stats/shorts/ze7n7f329e.jpg",
                          "https://bfstats.io/stats/shorts/ze7n7f329e.mp4?v=196872544",
                          "https://bfstats.io/stats/shorts/ze7n7f329e.jpg?v=368211",
                          "https://bfstats.io/stats/shorts/ze7n7f329e.mp4",
                          "https://bfstats.io/stats/shorts/ze7n7f329e.jpg",
                          "https://replay.bfstats.io/stats/shorts/ze7n7f329e.mp4?v=196872544",
                          "https://replay.bfstats.io/stats/shorts/ze7n7f329e.jpg?v=368211",
                          "https://replay.bfstats.io/stats/shorts/ze7n7f329e.mp4",
                          "https://replay.bfstats.io/stats/shorts/ze7n7f329e.jpg",
                          "https://replay.bfstats.io/s/ze7n7f329e",
                          "https://bfstats.io/replay/s/ze7n7f329e"
                        ]}'
                        purge_url="https://api.cloudflare.com/client/v4/zones/${CF_ZONE_ID}/purge_cache"
                        echo "Purging the rejected Ortona Short's exact URLs..."
                        if command -v curl >/dev/null 2>&1; then
                          response=$(curl -fsS --max-time 30 -X POST "$purge_url" \
                            -H "Authorization: Bearer ${CF_API_TOKEN}" \
                            -H "Content-Type: application/json" --data "$payload")
                        else
                          response=$(wget -qO- --timeout=30 \
                            --header="Authorization: Bearer ${CF_API_TOKEN}" \
                            --header="Content-Type: application/json" \
                            --post-data="$payload" "$purge_url")
                        fi
                        case "$(printf '%s' "$response" | tr -d '[:space:]')" in
                          *'"success":true'*) echo "Cloudflare purged the rejected Ortona Short." ;;
                          *) echo "Cloudflare did not confirm the Ortona purge." >&2; exit 1 ;;
                        esac
                      fi

                      # Viewer assets need no purge. Every file the image serves goes out with
                      # CDN-Cache-Control "max-age=0, must-revalidate"
                      # (mesh/nginx.conf), so the edge asks nginx whether its
                      # copy is current instead of handing it out, and a deploy
                      # is live on the next request in every PoP. This stage used
                      # to purge both whole hostnames, which also emptied the edge
                      # of every texture, glb, level and vendor file, so each
                      # deploy restarted the site cold on one node: measured
                      # 2026-10-20, hundreds of requests of 5 to 37 s on the first
                      # visits after a deploy. A future file class that needs edge
                      # caching with a non-zero TTL gets a CDN-Cache-Control TTL
                      # here AND a purge of its URLs from this stage, never the host.
                      '''
                    }
                  }
                }
              }
            }
          }
        // The dogfight school's refresh job (deploy/app/dogfights-cronjob.yaml,
        // features/dogfight-recordings). Build only: the CronJob pulls
        // :latest on its next run, and Jenkins' role does not cover CronJobs,
        // so the manifest itself is applied by hand.
        stage('Dogfights Pipeline') {
          when { anyOf { expression { env.DOGFIGHTS_CHANGED == 'true' }; expression { params.BUILD_ALL } } }
          stages {
            stage('Build Dogfights Docker Image') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('dind') {
                  withCredentials([
                    usernamePassword(credentialsId: 'jenkins-bf1942-stats-dockerhub-pat', usernameVariable: 'DOCKER_USERNAME', passwordVariable: 'DOCKER_PASSWORD')
                  ]) {
                    sh '''
                      echo "$DOCKER_PASSWORD" | docker login -u "$DOCKER_USERNAME" --password-stdin

                      docker buildx create --name multiarch-builder-dogfights --driver docker-container --use || true
                      docker buildx use multiarch-builder-dogfights

                      DOCKER_BUILDKIT=1 docker buildx build -f dogfights/Dockerfile . \
                        --platform linux/arm64 \
                        --build-arg BUILDKIT_PROGRESS=plain \
                        --push \
                        -t anskia/bfstats-dogfights:latest
                    '''
                  }
                }
              }
            }
          }
        }
        // BF1942 netcode room server (features/netcode-play-multiplayer,
        // P2). DISABLED by default: the deployment files are written and
        // NOT applied (repo convention — deployment is the owner's call),
        // and the ingress ConfigMap that routes /netcode is a manual step
        // no Jenkins stage performs: after this stage's apply, someone must
        // apply deploy/app/ingress/deployment.yaml and rollout restart the
        // haproxy deployment, because HAProxy resolves each backend name
        // once at boot. Flip NETCODE_ENABLED to 'true' when the server
        // exists and the owner wants it in the cluster. Left as a stage
        // rather than a note so the difference is one word, not a rewrite.
        stage('Netcode Pipeline') {
          when {
            allOf {
              expression { env.NETCODE_ENABLED == 'true' }
              anyOf { expression { env.NETCODE_CHANGED == 'true' }; expression { params.BUILD_ALL } }
            }
          }
          stages {
            stage('Build Netcode Docker Image') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('dind') {
                  withCredentials([
                    usernamePassword(credentialsId: 'jenkins-bf1942-stats-dockerhub-pat', usernameVariable: 'DOCKER_USERNAME', passwordVariable: 'DOCKER_PASSWORD')
                  ]) {
                    sh '''
                      echo "$DOCKER_PASSWORD" | docker login -u "$DOCKER_USERNAME" --password-stdin

                      docker buildx create --name multiarch-builder-netcode --driver docker-container --use || true
                      docker buildx use multiarch-builder-netcode

                      DOCKER_BUILDKIT=1 docker buildx build -f netcode/Dockerfile . \
                        --platform linux/arm64 \
                        --build-arg BUILDKIT_PROGRESS=plain \
                        --cache-from type=registry,ref=anskia/bfstats-netcode:buildcache \
                        --cache-to type=registry,ref=anskia/bfstats-netcode:buildcache,mode=max \
                        --push \
                        -t anskia/bfstats-netcode:latest
                    '''
                  }
                }
              }
            }
            stage('Deploy Netcode') {
              agent {
                kubernetes {
                  cloud 'Local k8s'
                  yamlFile 'deploy/pod.yaml'
                  nodeSelector 'kubernetes.io/hostname=bethany'
                }
              }
              steps {
                container('kubectl') {
                  withCredentials([
                    file(credentialsId: 'bf42-stats-k3s-kubeconfig', variable: 'KUBECONFIG_FILE')
                  ]) {
                    sh '''
                      set -euo pipefail
                      export KUBECONFIG="$KUBECONFIG_FILE"
                      kubectl -n bf42-stats apply -f deploy/app/netcode-deployment.yaml
                      kubectl -n bf42-stats rollout restart deployment/bfstats-netcode
                      kubectl -n bf42-stats rollout status deployment/bfstats-netcode --timeout=120s
                    '''
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
